import { Node } from 'node-red';
import { ScheduleService } from '../viis-schedule-executor-service';
import { TabiotSchedule } from '../../../orm/entities/schedule/TabiotSchedule';
import { ModbusClientCore } from '../../../core/modbus-client';
import { ModbusCmd } from '../type';

const PORT_DOWN = '[SERIAL-PORT-DOWN] Error: No such device or address, cannot open /dev/ttyUSB0';
const TIMED_OUT = '[STM32-WRITE-FAILED] Write coil 41 failed after 4 attempts: Timed out';

const reg = (key: string, address: number, boardId?: string): ModbusCmd => ({ key, value: 1, fc: 6, unitid: 3, address, quantity: 1, boardId });
const coil = (key: string, address: number, boardId?: string): ModbusCmd => ({ key, value: true, fc: 5, unitid: 3, address, quantity: 1, boardId });
const schedule = { name: 'lo-1', label: '01.Lô 1', status: 'running', action: '{}' } as TabiotSchedule;

function createService() {
    const node = {
        warn: jest.fn(), error: jest.fn(),
        context: () => ({ global: { get: jest.fn(() => []), set: jest.fn() } }),
    } as unknown as Node;
    const service = new ScheduleService(node, false, false, true, 20000);
    const delay = jest.spyOn(service, 'delay').mockResolvedValue(undefined);
    return { service, delay };
}

/** Board whose answers are decided per address; `unanswered` = distinct addresses that timed out since the last answer. */
function board(answer: (address: number) => string | undefined, unanswered = 0) {
    const write = jest.fn(async (address: number, _value: unknown) => {
        const error = answer(address);
        if (error) throw new Error(error);
    });
    const client = { writeCoil: write, writeRegister: write, getDiagnosticStatus: () => ({ unansweredAddresses: unanswered }) };
    return { client: client as unknown as ModbusClientCore, write, addresses: () => write.mock.calls.map(c => c[0]) };
}

// Same commands as "01.Lô 1" of the gateway "Vườn VIP Minh"
const lot1 = () => ({
    holdingCommands: [reg('valve_program_index', 19), reg('set_ec', 16), reg('iri_time', 2)],
    coilCommands: [coil('valve_0', 39), coil('power', 30)],
});

test('port gone before the start: one try, nothing else is attempted, nothing counts as sent', async () => {
    const { service, delay } = createService();
    const b = board(() => PORT_DOWN);

    const report = await service.executeModbusCommands(b.client, lot1(), schedule);

    expect(b.addresses()).toEqual([19]);
    expect(delay).not.toHaveBeenCalledWith(20000);
    expect(report.linkLost).toBe(true);
    const keys = report.steps.flatMap(s => s.keys);
    expect(keys.map(k => [k.key, k.status, k.neverSent])).toEqual([
        ['valve_program_index', 'fail', true], ['set_ec', 'fail', true], ['iri_time', 'fail', true],
        ['valve_0', 'fail', true], ['power', 'fail', true],
    ]);
});

test('port drops when the pump switches on: what was written before stays reported as written', async () => {
    const { service } = createService();
    const b = board(address => (address === 30 ? 'EPIPE' : undefined));

    const report = await service.executeModbusCommands(b.client, lot1(), schedule);

    expect(report.linkLost).toBe(true);
    const keys = report.steps.flatMap(s => s.keys);
    expect(keys.filter(k => k.status === 'pass').map(k => k.key)).toEqual(['valve_program_index', 'set_ec', 'iri_time', 'valve_0']);
    expect(keys.find(k => k.key === 'power')?.neverSent).toBeFalsy(); // may have reached the board
});

test('board silent on every address: the finish stops trying after the first key', async () => {
    const { service } = createService();
    const b = board(() => TIMED_OUT, 4);

    const { report, allSuccessful } = await service.resetModbusCommands(
        b.client, [...lot1().holdingCommands, ...lot1().coilCommands], schedule, true);

    expect(b.write).toHaveBeenCalledTimes(1);
    expect(report.linkLost).toBe(true);
    expect(allSuccessful).toBe(false);
});

test('one address that never answers on a live board keeps its three tries and does not stop the program', async () => {
    const { service } = createService();
    const b = board(address => (address === 16 ? TIMED_OUT : undefined), 1);

    const report = await service.executeModbusCommands(b.client, lot1(), schedule);

    expect(b.addresses()).toEqual([19, 16, 16, 16, 2, 39, 30]);
    expect(report.linkLost).toBeFalsy();
});

test('a program over two boards is written as before: the dead board does not stop the other one', async () => {
    const { service } = createService();
    const dead = board(() => PORT_DOWN);
    const alive = board(() => undefined);
    service.setBoardClientProvider(async (id) => (id === 'a' ? dead.client : alive.client));

    const report = await service.executeModbusCommands(alive.client, {
        holdingCommands: [reg('set_ec', 16, 'a'), reg('set_ph', 17, 'a')],
        coilCommands: [coil('valve_0', 39, 'b'), coil('power', 30, 'b')],
    }, schedule);

    expect(dead.addresses()).toEqual([16, 16, 16, 17, 17, 17]);
    expect(alive.addresses()).toEqual([39, 30]);
    expect(report.linkLost).toBeFalsy();
});

test('a port that breaks once and reopens at once does not stop the program', async () => {
    const { service } = createService();
    let glitch = true;
    const b = board(address => {
        if (address !== 39 || !glitch) return undefined;
        glitch = false;
        return 'Input/output error';
    });

    const report = await service.executeModbusCommands(b.client, lot1(), schedule);

    expect(b.addresses()).toEqual([19, 16, 2, 39, 39, 30]);
    expect(report.linkLost).toBeFalsy();
    expect(report.steps.flatMap(s => s.keys).every(k => k.status === 'pass')).toBe(true);
});
