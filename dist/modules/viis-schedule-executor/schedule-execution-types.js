"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.failedOutcomes = failedOutcomes;
exports.confirmedCommands = confirmedCommands;
function failedOutcomes(report) {
    return report.steps.flatMap(step => step.keys.filter(k => k.status === 'fail'));
}
/** The commands the board really took. Only these may be shown to the user as the device's state. */
function confirmedCommands(report, commands) {
    const target = (c) => `${c.fc}:${c.address}:${c.key}`;
    const passed = new Set(report.steps.flatMap(step => step.keys.filter(k => k.status === 'pass').map(target)));
    return commands.filter(cmd => passed.has(target(cmd)));
}
