/** What a failed Modbus request says about the link to the board. */
export type LinkErrorKind =
    | 'not_connected' // the connection could not be opened, so nothing was sent
    | 'io_error'      // the port broke while in use; the next request opens it again
    | 'no_answer'     // no reply in time: the board, or only this address, is silent
    | 'other';        // the board answered (Modbus exception), or not a link problem

const NOT_CONNECTED = /SERIAL-PORT-DOWN|Failed to reconnect|ENSURE-CONNECTED|Connection could not be established|cannot open/i;
const IO_ERROR = /EPIPE|EIO\b|Input\/output error|ENODEV|ENXIO|Port Not Open/i;
const NO_ANSWER = /timed? ?out|timeout/i;

export function classifyLinkError(message: string): LinkErrorKind {
    if (NOT_CONNECTED.test(message)) return 'not_connected';
    if (IO_ERROR.test(message)) return 'io_error';
    if (NO_ANSWER.test(message)) return 'no_answer';
    return 'other';
}

/** True when the request certainly never left the gateway. */
export function wasNeverSent(message: string): boolean {
    return classifyLinkError(message) === 'not_connected' || /QUEUE-TIMEOUT|QUEUE-EXPIRED|Port Not Open/.test(message);
}
