import { Node } from 'node-red';
import { ScheduleService } from '../viis-schedule-executor-service';
import { mayHaveSwitchedOn, ScheduleLinkLoss } from '../schedule-link-loss';
import { TabiotSchedule } from '../../../orm/entities/schedule/TabiotSchedule';
import { ModbusClientCore } from '../../../core/modbus-client';
import { ModbusCmd } from '../type';

const MINUTE = 60_000;
const coil = (key: string, address: number, boardId?: string): ModbusCmd => ({ key, value: true, fc: 5, unitid: 3, address, quantity: 1, boardId });
const reg = (key: string, address: number, value: number): ModbusCmd => ({ key, value, fc: 6, unitid: 3, address, quantity: 1 });

/** Fake board on a USB adapter that can be unplugged; keeps the outputs it was given. */
class Board {
    plugged = true;
    lastAnswer = Date.now();
    outputs: Record<number, unknown> = {};
    reads = 0;
    log: string[] = [];
    failAt?: number;
    silent = 0;
    mute = false;
    private request(kind: string, address: number, value?: unknown) {
        if (this.mute) throw new Error('Timed out');
        if (this.plugged && this.failAt === address) this.plugged = false;
        if (!this.plugged) throw new Error('[SERIAL-PORT-DOWN] cannot open /dev/ttyUSB0');
        this.lastAnswer = Date.now();
        if (value !== undefined) { this.outputs[address] = value; this.log.push(`${kind}${address}=${value}`); }
    }
    poll() { try { this.request('poll', 0); } catch { /* the poller goes on */ } }
    client = {
        writeCoil: async (address: number, value: boolean) => this.request('c', address, value),
        writeRegister: async (address: number, value: number) => this.request('r', address, value),
        readCoils: async (address: number) => { this.reads++; this.request('read', address); return { data: [false] }; },
        readHoldingRegisters: async (address: number) => { this.reads++; this.request('read', address); return { data: [0] }; },
        getDiagnosticStatus: () => ({ connected: this.plugged, unansweredAddresses: this.silent, lastSuccessfulIoAt: new Date(this.lastAnswer).toISOString() }),
    } as unknown as ModbusClientCore;
}

const COMMANDS: Record<string, ModbusCmd[]> = {
    'lo-1': [reg('iri_time', 2, 600), coil('valve_0', 39), coil('power', 30)],
    'lo-2': [reg('iri_time', 2, 600), coil('valve_1', 40), coil('power', 30)],
};
const lot = (name: string) => ({ name, label: name, status: 'finished', action: '{}' } as TabiotSchedule);
const split = (cmds: ModbusCmd[]) => ({
    holdingCommands: cmds.filter(c => c.fc === 6), coilCommands: cmds.filter(c => c.fc === 5), configParameters: [],
});

function setup() {
    const store: Record<string, unknown> = {};
    const global = { get: (k: string) => store[k], set: (k: string, v: unknown) => { store[k] = v; } };
    const node = { warn: jest.fn(), error: jest.fn(), context: () => ({ global }) } as unknown as Node;
    const service = new ScheduleService(node, false, false, true, 20000);
    jest.spyOn(service, 'delay').mockResolvedValue(undefined);
    jest.spyOn(service, 'mapScheduleToModbus').mockImplementation((s: TabiotSchedule) => split(COMMANDS[s.name]));
    const board = new Board();
    const linkLoss = new ScheduleLinkLoss(service, global);
    const start = async (name: string) => {
        const { holdingCommands, coilCommands } = split(COMMANDS[name]);
        const schedule = { ...lot(name), status: 'running' } as TabiotSchedule;
        return service.executeModbusCommands(board.client, { holdingCommands, coilCommands }, schedule);
    };
    return { service, board, linkLoss, start };
}
const nothingDue = () => false;

beforeEach(() => jest.useFakeTimers({ now: Date.parse('2026-12-22T08:30:00Z') }));
afterEach(() => jest.useRealTimers());

test('healthy link: a start is allowed without any extra read', async () => {
    const { board, linkLoss } = setup();
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
    expect(board.reads).toBe(0);
});

test('adapter missing at start time: reported once, then started as soon as the board answers again', async () => {
    const { board, linkLoss } = setup();
    board.plugged = false;
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('link_down');
    expect(linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], false)).toBe(true);

    jest.advanceTimersByTime(5000);
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('wait');

    board.plugged = true;
    board.poll();
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
});

test('without pollers the board is asked once a minute, so the program still starts', async () => {
    const { board, linkLoss } = setup();
    board.plugged = false;
    linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], false);
    for (let s = 0; s < 59; s++) {
        expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('wait');
        jest.advanceTimersByTime(1000);
    }
    expect(board.reads).toBe(0);

    board.plugged = true;
    jest.advanceTimersByTime(1000);
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
});

test('nothing reached the board: no OFF is sent later, and the next day is reported again', async () => {
    const { board, linkLoss, start } = setup();
    board.plugged = false;
    linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], mayHaveSwitchedOn(await start('lo-1')));

    board.plugged = true;
    jest.advanceTimersByTime(20 * MINUTE);
    board.poll();
    expect(await linkLoss.flushOwedOff(board.client, nothingDue)).toEqual([]);
    expect(board.log).toEqual([]);
    expect(linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], false)).toBe(true);
});

test('adapter drops when the pump switches on: OFF is owed and goes out before the next program', async () => {
    const { board, linkLoss, start } = setup();
    board.failAt = 30; // 22/12/2026 15:30:20
    linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], mayHaveSwitchedOn(await start('lo-1')));
    expect(board.outputs[39]).toBe(true); // valve left open

    // lot 2 is due while lot 1 still owes its OFF
    expect(await linkLoss.mayStart(board.client, lot('lo-2'))).toBe('link_down');
    linkLoss.startFailed(lot('lo-2'), COMMANDS['lo-2'], false);

    board.failAt = undefined;
    board.plugged = true;
    jest.advanceTimersByTime(15 * MINUTE);
    board.poll();
    expect(await linkLoss.mayStart(board.client, lot('lo-2'))).toBe('wait');

    const sent = await linkLoss.flushOwedOff(board.client, name => name === 'lo-2');
    expect(sent.map(s => s.schedule.name)).toEqual(['lo-1']);
    expect(board.outputs).toMatchObject({ 39: false, 30: false, 2: 0 });
    expect(await linkLoss.mayStart(board.client, lot('lo-2'))).toBe('yes');
});

test('link back while the program is still due: it is started again, not switched off', async () => {
    const { board, linkLoss, start } = setup();
    board.failAt = 30;
    linkLoss.startFailed(lot('lo-1'), COMMANDS['lo-1'], mayHaveSwitchedOn(await start('lo-1')));
    board.failAt = undefined;
    board.plugged = true;
    jest.advanceTimersByTime(1000);
    board.poll();

    expect(await linkLoss.flushOwedOff(board.client, name => name === 'lo-1')).toEqual([]);
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
    expect((await start('lo-1')).linkLost).toBeFalsy();
    linkLoss.started('lo-1');
    jest.advanceTimersByTime(20 * MINUTE);
    board.poll();
    expect(await linkLoss.flushOwedOff(board.client, nothingDue)).toEqual([]); // the normal finish does it
});

test('OFF lost at the end of a program is repeated until the board takes it', async () => {
    const { board, linkLoss, start } = setup();
    await start('lo-1');
    board.plugged = false;
    linkLoss.finishFailed(lot('lo-1'), COMMANDS['lo-1']);

    jest.advanceTimersByTime(MINUTE);
    expect(await linkLoss.flushOwedOff(board.client, nothingDue)).toEqual([]); // tried, still gone
    board.plugged = true;
    jest.advanceTimersByTime(MINUTE);
    expect(await linkLoss.flushOwedOff(board.client, nothingDue)).toHaveLength(1);
    expect(board.outputs).toMatchObject({ 39: false, 30: false, 2: 0 });
});

test('a program over two boards is never held back', async () => {
    const { service, board, linkLoss } = setup();
    jest.spyOn(service, 'mapScheduleToModbus').mockReturnValue(split([coil('valve_0', 39, 'a'), coil('power', 30, 'b')]));
    board.plugged = false;
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
});

// Trace of the copy of "Vườn VIP Minh": big poll groups, so only two start addresses ever time out
test('a board that answers nothing for 30 s is lost although only two addresses were asked', async () => {
    const { board, linkLoss } = setup();
    board.mute = true;
    board.silent = 2;
    jest.advanceTimersByTime(30_000);
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('link_down');
});

test('two bad addresses on a board that answered a moment ago do not hold the program', async () => {
    const { board, linkLoss } = setup();
    board.mute = true;
    board.silent = 2;
    jest.advanceTimersByTime(5_000);
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
});

test('a board that was silent earlier but answers now is not reported as lost', async () => {
    const { board, linkLoss } = setup();
    board.silent = 5;
    expect(await linkLoss.mayStart(board.client, lot('lo-1'))).toBe('yes');
    expect(board.reads).toBe(1);
});
