"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LINK_LOST_REASON = void 0;
exports.isLinkLost = isLinkLost;
exports.isBoardSilent = isBoardSilent;
exports.notSentOutcome = notSentOutcome;
const modbus_link_error_1 = require("../../core/modbus-link-error");
/** Shown to the user in the audit log. */
exports.LINK_LOST_REASON = 'Mất kết nối với bo mạch điều khiển';
/**
 * Whether a failed write means the board cannot be reached, as opposed to one bad or silent address. A port that
 * breaks while in use gets a second try: the adapter may be back at once.
 */
function isLinkLost(message, client, attempt) {
    const kind = (0, modbus_link_error_1.classifyLinkError)(message);
    if (kind === 'not_connected')
        return true;
    if (kind === 'io_error')
        return attempt > 1;
    return kind === 'no_answer' && isBoardSilent(client);
}
const SILENT_MS = 20000;
/**
 * True when the board answers nothing at all. One silent address can be a wrong map, so it takes three different
 * ones since the last answer, or two when that answer is long ago (a gateway may poll in just two big groups).
 */
function isBoardSilent(client) {
    var _a;
    const status = (_a = client.getDiagnosticStatus) === null || _a === void 0 ? void 0 : _a.call(client);
    if (!status)
        return false;
    if (status.unansweredAddresses >= 3)
        return true;
    const lastAnswer = status.lastSuccessfulIoAt ? Date.parse(status.lastSuccessfulIoAt) : Infinity;
    return status.unansweredAddresses === 2 && Date.now() - lastAnswer > SILENT_MS;
}
function notSentOutcome(cmd, phase) {
    return {
        key: cmd.key, phase, fc: cmd.fc, address: cmd.address, expected: cmd.value,
        status: 'fail', attempts: 0, error: 'link_lost', linkLost: true, neverSent: true,
    };
}
