"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createIdleGateState = createIdleGateState;
exports.parseIdlePublishConfig = parseIdlePublishConfig;
exports.resolveGatedKeys = resolveGatedKeys;
exports.applyIdleGate = applyIdleGate;
function createIdleGateState() {
    return { lastActiveAt: 0, sent: {}, sentAt: {} };
}
function stringList(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item !== "") : [];
}
function positive(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
/** Returns null when the gate is not configured or has no active or gated keys, so TB gets exactly what local gets. */
function parseIdlePublishConfig(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const source = raw;
    if (source.enabled === false) {
        return null;
    }
    const config = {
        activeKeys: stringList(source.activeKeys),
        gatedKeys: stringList(source.gatedKeys),
        gatedGroups: stringList(source.gatedGroups),
        graceMs: positive(source.graceMs, 120000),
        heartbeatMs: positive(source.heartbeatMs, 600000),
        idleThresholdFactor: positive(source.idleThresholdFactor, 5),
    };
    if (config.activeKeys.length === 0 || (config.gatedKeys.length === 0 && config.gatedGroups.length === 0)) {
        return null;
    }
    return config;
}
function resolveGatedKeys(config, pollingConfig) {
    var _a, _b, _c, _d;
    const keys = new Set(config.gatedKeys);
    for (const groupName of config.gatedGroups) {
        const group = pollingConfig[groupName];
        if (!group) {
            continue;
        }
        for (const key of [...((_a = group.coils) !== null && _a !== void 0 ? _a : []), ...((_b = group.discreteInputs) !== null && _b !== void 0 ? _b : []), ...((_c = group.input) !== null && _c !== void 0 ? _c : []), ...((_d = group.holding) !== null && _d !== void 0 ? _d : [])]) {
            keys.add(key);
        }
    }
    for (const key of config.activeKeys) {
        keys.delete(key);
    }
    return keys;
}
function isTruthy(value) {
    return value === true || (typeof value === "number" && value > 0);
}
function movedBy(current, previous) {
    if (typeof current === "number" && typeof previous === "number") {
        return Math.abs(current - previous);
    }
    return current === previous ? 0 : Number.POSITIVE_INFINITY;
}
/** Picks the values for the ThingsBoard output and records what was sent in `state`. */
function applyIdleGate(input) {
    var _a;
    const { config, gatedKeys, state, now } = input;
    if (config.activeKeys.some((key) => isTruthy(input.currentValues[key]))) {
        state.lastActiveAt = now;
    }
    const active = state.lastActiveAt > 0 && now - state.lastActiveAt <= config.graceMs;
    const values = {};
    for (const [key, value] of Object.entries(input.changedData)) {
        if (!gatedKeys.has(key)) {
            values[key] = value;
        }
    }
    for (const [key, value] of Object.entries(input.latestData)) {
        if (!gatedKeys.has(key)) {
            continue;
        }
        const previous = state.sent[key];
        const threshold = Number.isFinite(input.thresholds[key]) && input.thresholds[key] > 0 ? input.thresholds[key] : 0;
        let send;
        if (previous === undefined) {
            send = true;
        }
        else {
            const moved = movedBy(value, previous);
            const normal = moved > 0 && moved >= threshold;
            const heartbeatDue = now - ((_a = state.sentAt[key]) !== null && _a !== void 0 ? _a : 0) >= config.heartbeatMs;
            // A gated key without a threshold only gets the heartbeat while idle.
            const bigMove = threshold > 0 && moved >= threshold * config.idleThresholdFactor;
            send = active ? normal : normal && (bigMove || heartbeatDue);
        }
        if (send) {
            values[key] = value;
            state.sent[key] = value;
            state.sentAt[key] = now;
        }
    }
    return { values, active };
}
