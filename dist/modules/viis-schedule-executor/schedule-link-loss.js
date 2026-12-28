"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScheduleLinkLoss = exports.LINK_LOSS_KEY = void 0;
exports.mayHaveSwitchedOn = mayHaveSwitchedOn;
const modbus_link_error_1 = require("../../core/modbus-link-error");
const schedule_link_1 = require("./schedule-link");
exports.LINK_LOSS_KEY = 'scheduleLinkLoss';
/**
 * How often a lost board is asked directly: after 1 minute, then ever less often up to 10 minutes, because each
 * try can hold the tick for seconds. Any answer to a poller is noticed on the next tick anyway.
 */
const RETRY_MIN_MS = 60000;
const RETRY_MAX_MS = 10 * 60000;
const boardsOf = (commands) => new Set(commands.map(cmd => cmd.boardId));
/** True when a command of this run may have switched something on, i.e. the board may have received it. */
function mayHaveSwitchedOn(report) {
    return report.steps.some(step => step.phase !== 'config_publish'
        && step.keys.some(key => key.status !== 'blocked' && !key.neverSent && Boolean(key.expected)));
}
class ScheduleLinkLoss {
    constructor(service, store) {
        this.service = service;
        this.store = store;
    }
    /**
     * yes: start now. link_down: the board cannot be reached, report the start as failed. wait: already reported,
     * or another program on this board still owes its OFF, which must go out first.
     */
    async mayStart(modbusClient, schedule) {
        const { holdingCommands, coilCommands } = this.service.mapScheduleToModbus(schedule, { dryRun: true });
        const commands = [...holdingCommands, ...coilCommands];
        if (boardsOf(commands).size !== 1)
            return 'yes'; // config only, or several boards: one dead board must not hold the rest
        const [probe] = commands;
        const client = await this.service.clientFor(probe, modbusClient);
        const entry = this.entries()[schedule.name];
        const offOwed = this.isOffOwed(schedule.name, probe.boardId);
        if ((entry === null || entry === void 0 ? void 0 : entry.phase) === 'start') {
            return !offOwed && await this.isBack(schedule.name, entry, probe, client) ? 'yes' : 'wait';
        }
        if (await this.isDown(probe, client))
            return 'link_down';
        return offOwed ? 'wait' : 'yes';
    }
    /**
     * Remember a start that failed on a lost link; `mayBeOn` when its outputs may be ON all the same.
     * Returns true the first time in this time window.
     */
    startFailed(schedule, commands, mayBeOn) {
        var _a;
        const previous = this.entries()[schedule.name];
        const offCommands = mayBeOn ? commands : (_a = previous === null || previous === void 0 ? void 0 : previous.offCommands) !== null && _a !== void 0 ? _a : [];
        this.save(schedule, 'start', offCommands);
        return (previous === null || previous === void 0 ? void 0 : previous.phase) !== 'start';
    }
    started(scheduleName) {
        this.remove(scheduleName);
    }
    finishFailed(schedule, commands) {
        this.save(schedule, 'end', commands);
    }
    /** Send the OFF commands that are still owed, once their board answers again. Call before any program is started. */
    async flushOwedOff(modbusClient, isDue) {
        const sent = [];
        for (const [name, entry] of Object.entries(this.entries())) {
            if (entry.phase === 'start' && isDue(name))
                continue; // the start is retried instead
            if (entry.offCommands.length === 0) {
                this.remove(name);
                continue;
            }
            const client = await this.service.clientFor(entry.offCommands[0], modbusClient);
            if (!answeredSince(client, entry.lostAt) && Date.now() < entry.nextTryAt)
                continue;
            const schedule = { name, label: entry.label };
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
    isOffOwed(startingName, boardId) {
        return Object.entries(this.entries()).some(([name, entry]) => entry.offCommands.some(cmd => cmd.boardId === boardId)
            && !(name === startingName && entry.phase === 'start'));
    }
    async isDown(probe, client) {
        var _a;
        const status = (_a = client.getDiagnosticStatus) === null || _a === void 0 ? void 0 : _a.call(client);
        if (!status)
            return false;
        if (status.connected && status.unansweredAddresses < 2)
            return false;
        const result = await readOnce(probe, client);
        return result === 'not_connected' || (result === 'no_answer' && (0, schedule_link_1.isBoardSilent)(client));
    }
    async isBack(name, entry, probe, client) {
        if (answeredSince(client, entry.lostAt))
            return true;
        if (Date.now() < entry.nextTryAt)
            return false;
        this.put(name, Object.assign(Object.assign({}, entry), { nextTryAt: Date.now() + RETRY_MIN_MS }));
        const result = await readOnce(probe, client);
        return result === 'answered' || result === 'other';
    }
    entries() {
        return Object.assign({}, (this.store.get(exports.LINK_LOSS_KEY) || {}));
    }
    save(schedule, phase, offCommands) {
        const now = Date.now();
        const previous = this.entries()[schedule.name];
        const since = (previous === null || previous === void 0 ? void 0 : previous.phase) === phase ? previous.since : now;
        const wait = Math.min(Math.max(now - since, RETRY_MIN_MS), RETRY_MAX_MS);
        this.put(schedule.name, { phase, label: schedule.label, since, lostAt: now, nextTryAt: now + wait, offCommands });
    }
    put(name, entry) {
        this.store.set(exports.LINK_LOSS_KEY, Object.assign(Object.assign({}, this.entries()), { [name]: entry }));
    }
    remove(name) {
        const entries = this.entries();
        if (!(name in entries))
            return;
        delete entries[name];
        this.store.set(exports.LINK_LOSS_KEY, entries);
    }
}
exports.ScheduleLinkLoss = ScheduleLinkLoss;
function answeredSince(client, since) {
    var _a;
    const last = (_a = client.getDiagnosticStatus) === null || _a === void 0 ? void 0 : _a.call(client).lastSuccessfulIoAt;
    return last !== undefined && Date.parse(last) > since;
}
async function readOnce(cmd, client) {
    try {
        await (cmd.fc === 5 ? client.readCoils(cmd.address, 1) : client.readHoldingRegisters(cmd.address, 1));
        return 'answered';
    }
    catch (error) {
        return (0, modbus_link_error_1.classifyLinkError)(error.message);
    }
}
