import { ModbusClientCore } from '../../core/modbus-client';
import { classifyLinkError } from '../../core/modbus-link-error';
import { KeyOutcome, SchedulePhase } from './schedule-execution-types';
import { ModbusCmd } from './type';

/** Shown to the user in the audit log. */
export const LINK_LOST_REASON = 'Mất kết nối với bo mạch điều khiển';

/** Link state shared by all writes of one start or finish. */
export interface RunLink {
    lost: boolean;
}

/**
 * Whether a failed write means the board cannot be reached, as opposed to one bad or silent address. A port that
 * breaks while in use gets a second try: the adapter may be back at once.
 */
export function isLinkLost(message: string, client: ModbusClientCore, attempt: number): boolean {
    const kind = classifyLinkError(message);
    if (kind === 'not_connected') return true;
    if (kind === 'io_error') return attempt > 1;
    return kind === 'no_answer' && isBoardSilent(client);
}

const SILENT_MS = 20_000;

/**
 * True when the board answers nothing at all. One silent address can be a wrong map, so it takes three different
 * ones since the last answer, or two when that answer is long ago (a gateway may poll in just two big groups).
 */
export function isBoardSilent(client: ModbusClientCore): boolean {
    const status = client.getDiagnosticStatus?.();
    if (!status) return false;
    if (status.unansweredAddresses >= 3) return true;
    const lastAnswer = status.lastSuccessfulIoAt ? Date.parse(status.lastSuccessfulIoAt) : Infinity;
    return status.unansweredAddresses === 2 && Date.now() - lastAnswer > SILENT_MS;
}

export function notSentOutcome(cmd: ModbusCmd, phase: SchedulePhase): KeyOutcome {
    return {
        key: cmd.key, phase, fc: cmd.fc, address: cmd.address, expected: cmd.value,
        status: 'fail', attempts: 0, error: 'link_lost', linkLost: true, neverSent: true,
    };
}
