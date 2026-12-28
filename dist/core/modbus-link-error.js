"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.classifyLinkError = classifyLinkError;
exports.wasNeverSent = wasNeverSent;
const NOT_CONNECTED = /SERIAL-PORT-DOWN|Failed to reconnect|ENSURE-CONNECTED|Connection could not be established|cannot open/i;
const IO_ERROR = /EPIPE|EIO\b|Input\/output error|ENODEV|ENXIO|Port Not Open/i;
const NO_ANSWER = /timed? ?out|timeout/i;
function classifyLinkError(message) {
    if (NOT_CONNECTED.test(message))
        return 'not_connected';
    if (IO_ERROR.test(message))
        return 'io_error';
    if (NO_ANSWER.test(message))
        return 'no_answer';
    return 'other';
}
/** True when the request certainly never left the gateway. */
function wasNeverSent(message) {
    return classifyLinkError(message) === 'not_connected' || /QUEUE-TIMEOUT|QUEUE-EXPIRED|Port Not Open/.test(message);
}
