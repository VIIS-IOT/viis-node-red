import { ModbusCmd } from './type';

export type ScheduleAction = 'start' | 'end';

export type SchedulePhase =
    | 'reset_unused_holding'
    | 'set_holding'
    | 'set_valve_program'
    | 'open_valves'
    | 'other_coils'
    | 'water_hammer_delay'
    | 'start_pumps'
    | 'system_power'
    | 'reset_holding'
    | 'stop_pumps'
    | 'close_valves'
    | 'config_publish';

export type KeyOutcomeStatus = 'pass' | 'fail' | 'skipped' | 'blocked';

export interface KeyOutcome {
    key: string;
    phase: SchedulePhase;
    fc: number;
    address: number;
    expected: number | boolean;
    rawWritten?: number | boolean;
    read?: number | boolean;
    status: KeyOutcomeStatus;
    attempts: number;
    error?: string;
    verifySkipped?: boolean;
    /** The link to the board was lost at this key, or before it (then `attempts` is 0). */
    linkLost?: boolean;
    /** The command certainly never reached the board. */
    neverSent?: boolean;
}

export interface ExecutionStep {
    phase: SchedulePhase;
    ts: number;
    ok: boolean;
    duration_ms?: number;
    keys: KeyOutcome[];
}

export interface ExecutionReport {
    runId: string;
    action: ScheduleAction;
    scheduleId: string;
    steps: ExecutionStep[];
    /** The link to the board was lost during this run and the remaining commands were not tried. */
    linkLost?: boolean;
}

export function failedOutcomes(report: ExecutionReport): KeyOutcome[] {
    return report.steps.flatMap(step => step.keys.filter(k => k.status === 'fail'));
}

/** The commands the board really took. Only these may be shown to the user as the device's state. */
export function confirmedCommands<T extends ModbusCmd>(report: ExecutionReport, commands: T[]): T[] {
    const target = (c: { key: string; fc: number; address: number }) => `${c.fc}:${c.address}:${c.key}`;
    const passed = new Set(report.steps.flatMap(step => step.keys.filter(k => k.status === 'pass').map(target)));
    return commands.filter(cmd => passed.has(target(cmd)));
}

export type { ModbusCmd };
