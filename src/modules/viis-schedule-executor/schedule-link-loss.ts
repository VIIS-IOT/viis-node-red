import { ModbusClientCore } from '../../core/modbus-client';
import { classifyLinkError, LinkErrorKind } from '../../core/modbus-link-error';
import { TabiotSchedule } from '../../orm/entities/schedule/TabiotSchedule';
import { ExecutionReport } from './schedule-execution-types';
import { isBoardSilent } from './schedule-link';
import { ModbusCmd } from './type';
import type { ScheduleService } from './viis-schedule-executor-service';

export const LINK_LOSS_KEY = 'scheduleLinkLoss';
/**
 * How often a lost board is asked directly: after 1 minute, then ever less often up to 10 minutes, because each
 * try can hold the tick for seconds. Any answer to a poller is noticed on the next tick anyway.
 */
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * What a program still owes after the link to its board was lost. Kept in the global context, not cleared at
 * startup: an output that was switched on stays on through a Node-RED restart.
 */
interface LinkLossEntry {
    /** start: not started, retried while the program is due. end: only the OFF commands are owed. */
    phase: 'start' | 'end';
    label?: string;
    /** First and latest failure. */
    since: number;
    lostAt: number;
    nextTryAt: number;
    /** Commands whose outputs may be ON although no OFF was confirmed. */
    offCommands: ModbusCmd[];
}

type Entries = Record<string, LinkLossEntry>;
type ContextStore = { get(key: string): unknown; set(key: string, value: unknown): void };
type ScheduleRef = Pick<TabiotSchedule, 'name' | 'label'>;

export interface OwedOffSent {
    schedule: TabiotSchedule;
    commands: ModbusCmd[];
    report: ExecutionReport;
    lateMs: number;
}

const boardsOf = (commands: ModbusCmd[]) => new Set(commands.map(cmd => cmd.boardId));

/** True when a command of this run may have switched something on, i.e. the board may have received it. */
export function mayHaveSwitchedOn(report: ExecutionReport): boolean {
    return report.steps.some(step => step.phase !== 'config_publish'
        && step.keys.some(key => key.status !== 'blocked' && !key.neverSent && Boolean(key.expected)));
}

export class ScheduleLinkLoss {
    constructor(private readonly service: ScheduleService, private readonly store: ContextStore) {}

    /**
     * yes: start now. link_down: the board cannot be reached, report the start as failed. wait: already reported,
     * or another program on this board still owes its OFF, which must go out first.
     */
    async mayStart(modbusClient: ModbusClientCore, schedule: TabiotSchedule): Promise<'yes' | 'wait' | 'link_down'> {
        const { holdingCommands, coilCommands } = this.service.mapScheduleToModbus(schedule, { dryRun: true });
        const commands = [...holdingCommands, ...coilCommands];
        if (boardsOf(commands).size !== 1) return 'yes'; // config only, or several boards: one dead board must not hold the rest
        const [probe] = commands;
        const client = await this.service.clientFor(probe, modbusClient);
        const entry = this.entries()[schedule.name];
        const offOwed = this.isOffOwed(schedule.name, probe.boardId);

        if (entry?.phase === 'start') {
            return !offOwed && await this.isBack(schedule.name, entry, probe, client) ? 'yes' : 'wait';
        }
        if (await this.isDown(probe, client)) return 'link_down';
        return offOwed ? 'wait' : 'yes';
    }

    /**
     * Remember a start that failed on a lost link; `mayBeOn` when its outputs may be ON all the same.
     * Returns true the first time in this time window.
     */
    startFailed(schedule: ScheduleRef, commands: ModbusCmd[], mayBeOn: boolean): boolean {
        const previous = this.entries()[schedule.name];
        const offCommands = mayBeOn ? commands : previous?.offCommands ?? [];
        this.save(schedule, 'start', offCommands);
        return previous?.phase !== 'start';
    }

    started(scheduleName: string): void {
        this.remove(scheduleName);
    }

    finishFailed(schedule: ScheduleRef, commands: ModbusCmd[]): void {
        this.save(schedule, 'end', commands);
    }

    /** Send the OFF commands that are still owed, once their board answers again. Call before any program is started. */
    async flushOwedOff(modbusClient: ModbusClientCore, isDue: (scheduleName: string) => boolean): Promise<OwedOffSent[]> {
        const sent: OwedOffSent[] = [];
        for (const [name, entry] of Object.entries(this.entries())) {
            if (entry.phase === 'start' && isDue(name)) continue; // the start is retried instead
            if (entry.offCommands.length === 0) {
                this.remove(name);
                continue;
            }
            const client = await this.service.clientFor(entry.offCommands[0], modbusClient);
            if (!answeredSince(client, entry.lostAt) && Date.now() < entry.nextTryAt) continue;

            const schedule = { name, label: entry.label } as TabiotSchedule;
            const { report } = await this.service.resetModbusCommands(modbusClient, entry.offCommands, schedule, true);
            if (report.linkLost) {
                this.save(schedule, entry.phase, entry.offCommands);
                continue; // still lost
            }
            this.remove(name);
            sent.push({ schedule, commands: entry.offCommands, report, lateMs: Date.now() - entry.since });
        }
        return sent;
    }

    private isOffOwed(startingName: string, boardId: string | undefined): boolean {
        return Object.entries(this.entries()).some(([name, entry]) =>
            entry.offCommands.some(cmd => cmd.boardId === boardId)
            && !(name === startingName && entry.phase === 'start'));
    }

    private async isDown(probe: ModbusCmd, client: ModbusClientCore): Promise<boolean> {
        const status = client.getDiagnosticStatus?.();
        if (!status) return false;
        if (status.connected && status.unansweredAddresses < 2) return false;
        const result = await readOnce(probe, client);
        return result === 'not_connected' || (result === 'no_answer' && isBoardSilent(client));
    }

    private async isBack(name: string, entry: LinkLossEntry, probe: ModbusCmd, client: ModbusClientCore): Promise<boolean> {
        if (answeredSince(client, entry.lostAt)) return true;
        if (Date.now() < entry.nextTryAt) return false;
        this.put(name, { ...entry, nextTryAt: Date.now() + RETRY_MIN_MS });
        const result = await readOnce(probe, client);
        return result === 'answered' || result === 'other';
    }

    private entries(): Entries {
        return { ...((this.store.get(LINK_LOSS_KEY) as Entries) || {}) };
    }

    private save(schedule: ScheduleRef, phase: LinkLossEntry['phase'], offCommands: ModbusCmd[]): void {
        const now = Date.now();
        const previous = this.entries()[schedule.name];
        const since = previous?.phase === phase ? previous.since : now;
        const wait = Math.min(Math.max(now - since, RETRY_MIN_MS), RETRY_MAX_MS);
        this.put(schedule.name, { phase, label: schedule.label, since, lostAt: now, nextTryAt: now + wait, offCommands });
    }

    private put(name: string, entry: LinkLossEntry): void {
        this.store.set(LINK_LOSS_KEY, { ...this.entries(), [name]: entry });
    }

    private remove(name: string): void {
        const entries = this.entries();
        if (!(name in entries)) return;
        delete entries[name];
        this.store.set(LINK_LOSS_KEY, entries);
    }
}

function answeredSince(client: ModbusClientCore, since: number): boolean {
    const last = client.getDiagnosticStatus?.().lastSuccessfulIoAt;
    return last !== undefined && Date.parse(last) > since;
}

async function readOnce(cmd: ModbusCmd, client: ModbusClientCore): Promise<LinkErrorKind | 'answered'> {
    try {
        await (cmd.fc === 5 ? client.readCoils(cmd.address, 1) : client.readHoldingRegisters(cmd.address, 1));
        return 'answered';
    } catch (error) {
        return classifyLinkError((error as Error).message);
    }
}
