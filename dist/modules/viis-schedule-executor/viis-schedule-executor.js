"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const viis_schedule_executor_service_1 = require("./viis-schedule-executor-service");
const client_registry_1 = __importDefault(require("../../core/client-registry"));
const global_context_helper_1 = require("../../ultils/global-context-helper");
const schedule_execution_types_1 = require("./schedule-execution-types");
const schedule_link_1 = require("./schedule-link");
const schedule_link_loss_1 = require("./schedule-link-loss");
const schedule_side_effects_1 = require("./schedule-side-effects");
const schedule_tick_guard_1 = require("./schedule-tick-guard");
const resilience_utils_1 = require("./resilience-utils");
const schedule_eligibility_1 = require("./schedule-eligibility");
const schedule_board_routing_1 = require("./schedule-board-routing");
const uuid_1 = require("uuid");
/** Longest a reporting side effect (notification, schedule log, telemetry, audit) may hold a tick. */
const SIDE_EFFECT_TIMEOUT_MS = 15000;
/** Watchdog for one executor tick; START with water-hammer delay and verify retries stays well under it. */
const TICK_TIMEOUT_MS = 180000;
const SCHEDULE_EXECUTOR_HEARTBEAT_KEY = "scheduleExecutorHeartbeat";
module.exports = function (RED) {
    const CONFIG_SNAPSHOT_DELAY_MS = 5000; // after a program change, so the snapshot arrives last
    const CONFIG_SNAPSHOT_INTERVAL_MS = 10 * 60000;
    function ScheduleExecutorNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        // Initialize global activeModbusCommands with type
        const globalContext = node.context().global;
        // STARTUP RECOVERY: Track if this is a fresh startup (power cycle recovery)
        // Use a unique startup ID to detect restarts
        const currentStartupId = `startup_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        const lastStartupId = globalContext.get("scheduleExecutorStartupId") || null;
        const isStartupRecovery = !lastStartupId || lastStartupId !== currentStartupId;
        if (isStartupRecovery) {
            // Mark this startup
            globalContext.set("scheduleExecutorStartupId", currentStartupId);
            globalContext.set("scheduleExecutorStartupTime", Date.now());
            // CRITICAL: Clear all potentially stale global state on startup
            // This prevents stuck schedules after power outage
            const existingActiveCommands = globalContext.get("activeModbusCommands") || {};
            const existingStatusHistory = globalContext.get("scheduleStatusHistory") || {};
            const existingTimestamps = globalContext.get("scheduleLastCheckTimestamps") || {};
            const staleCommandCount = Object.keys(existingActiveCommands).length;
            const staleStatusCount = Object.keys(existingStatusHistory).length;
            const staleTimestampCount = Object.keys(existingTimestamps).length;
            if (staleCommandCount > 0 || staleStatusCount > 0 || staleTimestampCount > 0) {
                node.warn(`🔄 STARTUP RECOVERY: Detected potential stale state from power outage`);
                node.warn(`   - activeModbusCommands: ${staleCommandCount} entries (clearing)`);
                node.warn(`   - scheduleStatusHistory: ${staleStatusCount} entries (clearing)`);
                node.warn(`   - scheduleLastCheckTimestamps: ${staleTimestampCount} entries (clearing)`);
                // Clear all stale state - schedules will be re-evaluated fresh
                // NOTE: Do NOT clear configKeyValues and scheduleConfigKeys - these preserve config structure
                // and should only be updated by schedule execution, not cleared on startup
                globalContext.set("activeModbusCommands", {});
                globalContext.set("scheduleStatusHistory", {});
                globalContext.set("scheduleLastCheckTimestamps", {});
                globalContext.set("manualModbusOverrides", {});
                node.warn(`✅ STARTUP RECOVERY: Cleared stale active state - schedules will start fresh`);
                node.warn(`ℹ️ Preserved configKeyValues and scheduleConfigKeys (config structure maintained)`);
            }
            else {
                // Initialize empty objects for fresh startup
                globalContext.set("activeModbusCommands", {});
                globalContext.set("manualModbusOverrides", {});
                globalContext.set("scheduleLastCheckTimestamps", {});
                globalContext.set("scheduleStatusHistory", {});
                // Initialize config tracking but don't clear if exists (preserve structure)
                if (!globalContext.get("scheduleConfigKeys")) {
                    globalContext.set("scheduleConfigKeys", {});
                }
                if (!globalContext.get("configKeyValues")) {
                    globalContext.set("configKeyValues", {});
                }
            }
        }
        else {
            // Not a fresh startup, just ensure variables exist
            if (!globalContext.get("activeModbusCommands")) {
                globalContext.set("activeModbusCommands", {});
            }
            if (!globalContext.get("manualModbusOverrides")) {
                globalContext.set("manualModbusOverrides", {});
            }
            if (!globalContext.get("scheduleLastCheckTimestamps")) {
                globalContext.set("scheduleLastCheckTimestamps", {});
            }
            if (!globalContext.get("scheduleStatusHistory")) {
                globalContext.set("scheduleStatusHistory", {});
            }
            if (!globalContext.get("scheduleConfigKeys")) {
                globalContext.set("scheduleConfigKeys", {});
            }
            if (!globalContext.get("configKeyValues")) {
                globalContext.set("configKeyValues", {});
            }
        }
        if (isStartupRecovery) {
            (0, schedule_tick_guard_1.clearAllScheduleTransitions)(globalContext);
        }
        else if (!globalContext.get(schedule_tick_guard_1.SCHEDULE_IN_FLIGHT_KEY)) {
            globalContext.set(schedule_tick_guard_1.SCHEDULE_IN_FLIGHT_KEY, {});
        }
        node.name = config.name;
        const debugEnable = config.debugEnable; // Read debugEnable from config
        const verifyAfterWrite = config.verifyAfterWrite !== false; // Default to true if not specified
        const skipCoilVerify = config.skipCoilVerify !== false; // Default to true (skip) if not specified
        const cleanupInterval = config.cleanupInterval || 8; // Read cleanupInterval from config, default 8 minutes
        const waterHammerDelayMs = (0, viis_schedule_executor_service_1.resolveWaterHammerDelayMs)(config.waterHammerDelay);
        // Multi-board state variables
        let currentBoardId = config.boardId;
        let isMultiBoardMode = false;
        let currentModbusConfig = null;
        // Helper function for conditional logging
        const debugLog = (message) => {
            if (debugEnable) {
                node.warn(message);
            }
        };
        debugLog(`Cleanup interval set to: ${cleanupInterval} minutes`);
        debugLog(`Water-hammer delay set to: ${waterHammerDelayMs} ms`);
        // Initialize GlobalContextHelper
        const globalHelper = new global_context_helper_1.GlobalContextHelper(node.context());
        // Helper function to check and track status changes
        const hasStatusChanged = (scheduleName, newStatus) => {
            const statusHistory = globalContext.get("scheduleStatusHistory") || {};
            const previousStatus = statusHistory[scheduleName];
            const changed = previousStatus !== newStatus;
            if (changed && debugEnable) {
                debugLog(`Status changed for ${scheduleName}: ${previousStatus || 'undefined'} -> ${newStatus}`);
            }
            // Update status history
            statusHistory[scheduleName] = newStatus;
            globalContext.set("scheduleStatusHistory", statusHistory);
            return changed;
        };
        // Helper function to clear status history for a schedule (call when schedule successfully finishes)
        const clearStatusHistory = (scheduleName) => {
            const statusHistory = globalContext.get("scheduleStatusHistory") || {};
            if (statusHistory[scheduleName]) {
                debugLog(`Clearing status history for ${scheduleName} (was: ${statusHistory[scheduleName]})`);
                delete statusHistory[scheduleName];
                globalContext.set("scheduleStatusHistory", statusHistory);
            }
        };
        // Helper function to check and clean stale "running" entries in status history
        // This runs periodically to clean up schedules that are stuck as "running"
        const cleanStaleStatusHistory = () => {
            const statusHistory = globalContext.get("scheduleStatusHistory") || {};
            const lastCleanupKey = "scheduleStatusHistoryLastCleanup";
            const lastCleanup = globalContext.get(lastCleanupKey) || 0;
            const now = Date.now();
            const cleanupIntervalMs = cleanupInterval * 60 * 1000; // Convert minutes to milliseconds
            // Run cleanup based on configured interval
            if (now - lastCleanup < cleanupIntervalMs) {
                return;
            }
            let cleanedCount = 0;
            const currentRunningSchedules = Object.keys(globalContext.get("activeModbusCommands") || {});
            for (const scheduleId in statusHistory) {
                // If status is "running" but schedule is NOT in activeModbusCommands, it's stale
                if (statusHistory[scheduleId] === "running" && !currentRunningSchedules.includes(scheduleId)) {
                    debugLog(`Cleaning stale status history: ${scheduleId} (was stuck as 'running')`);
                    delete statusHistory[scheduleId];
                    cleanedCount++;
                }
            }
            if (cleanedCount > 0) {
                globalContext.set("scheduleStatusHistory", statusHistory);
                node.warn(`🧹 CLEANUP: Removed ${cleanedCount} stale 'running' entries from scheduleStatusHistory`);
            }
            globalContext.set(lastCleanupKey, now);
        };
        // Initialize ScheduleService with debugEnable setting
        let scheduleService;
        try {
            scheduleService = new viis_schedule_executor_service_1.ScheduleService(node, verifyAfterWrite, debugEnable, skipCoilVerify, waterHammerDelayMs);
            debugLog("ScheduleService initialized successfully");
        }
        catch (error) {
            node.error(`Failed to initialize ScheduleService: ${error.message}`);
            return;
        }
        const linkLoss = new schedule_link_loss_1.ScheduleLinkLoss(scheduleService, globalContext);
        // Connect to ProtectionGateService if available
        const protectionGate = globalContext.get('protectionGateService');
        if (protectionGate) {
            scheduleService.setProtectionGate(protectionGate);
            debugLog("ProtectionGateService connected to ScheduleService");
        }
        else {
            debugLog("ProtectionGateService not found in global context — protection disabled");
        }
        // Helper function to read Modbus config
        const readModbusConfig = () => {
            const boardsConfig = globalHelper.getEnvVar('MODBUS_BOARDS', null);
            if (boardsConfig) {
                try {
                    let boards;
                    // Handle both already-parsed array and JSON string
                    if (Array.isArray(boardsConfig)) {
                        boards = boardsConfig;
                    }
                    else if (typeof boardsConfig === 'string') {
                        boards = JSON.parse(boardsConfig);
                    }
                    else {
                        node.error(`Invalid MODBUS_BOARDS type: ${typeof boardsConfig}`);
                        boards = null;
                    }
                    if (Array.isArray(boards) && boards.length > 0) {
                        return {
                            mode: 'multi',
                            boards: boards,
                            defaultBoard: globalHelper.getEnvVar('MODBUS_DEFAULT_BOARD', boards[0].id)
                        };
                    }
                }
                catch (e) {
                    node.error(`Failed to parse MODBUS_BOARDS: ${e}`);
                }
            }
            return {
                mode: 'single',
                config: {
                    type: globalHelper.getEnvVar("MODBUS_TYPE", "TCP"),
                    host: globalHelper.getEnvVar("MODBUS_HOST", "localhost"),
                    tcpPort: globalHelper.getNumericEnvVar("MODBUS_TCP_PORT", 502),
                    serialPort: globalHelper.getEnvVar("MODBUS_SERIAL_PORT", "/dev/ttyUSB0"),
                    baudRate: globalHelper.getNumericEnvVar("MODBUS_BAUD_RATE", 9600),
                    parity: globalHelper.getEnvVar("MODBUS_PARITY", "none"),
                    unitId: globalHelper.getNumericEnvVar("MODBUS_UNIT_ID", 1),
                    timeout: globalHelper.getNumericEnvVar("MODBUS_TIMEOUT", 5000),
                    reconnectInterval: globalHelper.getNumericEnvVar("MODBUS_RECONNECT_INTERVAL", 5000),
                }
            };
        };
        // Initialize Modbus configuration
        const configData = readModbusConfig();
        currentModbusConfig = Object.assign({}, configData);
        // Auto-detect mode
        if (configData.mode === 'multi') {
            isMultiBoardMode = true;
            debugLog(`Multi-board mode detected with ${configData.boards.length} boards`);
            const multiConfig = {
                mode: 'multi',
                defaultBoard: configData.defaultBoard,
                boards: configData.boards
            };
            client_registry_1.default.initializeMultiBoardConfig(multiConfig, node);
            // Route every command to the board that owns its key (boards may share addresses).
            scheduleService.setBoardClientProvider((boardId) => client_registry_1.default.getModbusClientV2(boardId, node));
        }
        else {
            isMultiBoardMode = false;
            debugLog(`Single-board mode: ${configData.config.type} ${configData.config.host}:${configData.config.tcpPort}`);
        }
        // ThingsBoard MQTT configuration
        const thingsboardConfig = {
            broker: `mqtt://${globalHelper.getEnvVar("THINGSBOARD_HOST", "mqtt.viis.tech")}:${globalHelper.getEnvVar("THINGSBOARD_PORT", "1883")}`,
            clientId: `node-red-tb-${Math.random().toString(16).substring(2, 10)}`,
            username: globalHelper.getEnvVar("DEVICE_ACCESS_TOKEN", ""),
            password: globalHelper.getEnvVar("THINGSBOARD_PASSWORD", ""),
            qos: 1,
        };
        // EMQX (local) MQTT configuration
        const emqxConfig = {
            broker: `mqtt://${globalHelper.getEnvVar("EMQX_HOST", "emqx")}:${globalHelper.getEnvVar("EMQX_PORT", "1883")}`,
            clientId: `node-red-emqx-${Math.random().toString(16).substring(2, 10)}`,
            username: globalHelper.getEnvVar("EMQX_USERNAME", ""),
            password: globalHelper.getEnvVar("EMQX_PASSWORD", ""),
            qos: 1,
        };
        // Get Modbus client
        let modbusClient;
        let modbusUnitId;
        // Async initialization - defer Modbus client setup
        const modbusClientPromise = (async () => {
            if (isMultiBoardMode) {
                const boardToUse = currentBoardId || configData.defaultBoard;
                debugLog(`Getting client for board: ${boardToUse}`);
                const client = await client_registry_1.default.getModbusClientV2(boardToUse, node);
                // Get unitId from board config
                const boardConfig = configData.boards.find((b) => b.id === boardToUse);
                return { client, unitId: (boardConfig === null || boardConfig === void 0 ? void 0 : boardConfig.unitId) || 1 };
            }
            else {
                const client = await client_registry_1.default.getModbusClientV2(configData.config, node);
                return { client, unitId: configData.config.unitId };
            }
        })();
        // Initialize synchronously - actual connection happens in background
        modbusClientPromise.then(({ client, unitId }) => {
            modbusClient = client;
            modbusUnitId = unitId;
            debugLog(`Modbus client initialized for unitId: ${modbusUnitId}`);
        }).catch(error => {
            node.error(`Failed to initialize Modbus client: ${error.message}`);
        });
        const enqueueInput = (0, schedule_tick_guard_1.createSerializedQueue)({
            jobTimeoutMs: TICK_TIMEOUT_MS,
            onJobTimeout: (timeoutMs) => {
                node.error(`🚨 SCHEDULE EXECUTOR WATCHDOG: tick still running after ${timeoutMs}ms, abandoned so schedules keep running. In flight: ${JSON.stringify(globalContext.get(schedule_tick_guard_1.SCHEDULE_IN_FLIGHT_KEY) || {})}`);
                node.status({ fill: "red", shape: "ring", text: "Tick watchdog fired" });
            },
        });
        const sideEffect = (label, work) => (0, schedule_tick_guard_1.runBoundedSideEffect)(label, work, SIDE_EFFECT_TIMEOUT_MS, (message) => node.warn(`⚠️ SIDE EFFECT ${message}`));
        node.on("input", function (msg, send, done) {
            enqueueInput(async () => {
                var _a, _b;
                globalContext.set(SCHEDULE_EXECUTOR_HEARTBEAT_KEY, { lastTickAt: Date.now() });
                try {
                    // Ensure Modbus client is ready before processing
                    if (!modbusClient) {
                        await modbusClientPromise.then(({ client, unitId }) => {
                            modbusClient = client;
                            modbusUnitId = unitId;
                        });
                    }
                    // Initialize MQTT clients
                    const thingsboardClient = await client_registry_1.default.getThingsboardMqttClient(thingsboardConfig, node);
                    const emqxClient = await client_registry_1.default.getLocalMqttClient(emqxConfig, node);
                    debugLog(`MQTT TB connected: ${thingsboardClient.isConnected()}, EMQX connected: ${emqxClient.isConnected()}`);
                    client_registry_1.default.logConnectionCounts(node);
                    // Check and clear overrides if no schedules are running
                    const activeModbusCommands = node.context().global.get("activeModbusCommands") || {};
                    if (Object.keys(activeModbusCommands).length === 0) {
                        node.context().global.set("manualModbusOverrides", {});
                        debugLog("No schedules running. Cleared manualModbusOverrides.");
                    }
                    // Handle RPC command
                    if (msg.payload && typeof msg.payload === 'object' && 'method' in msg.payload && msg.payload.method === "schedule-disable-by-backend") {
                        const payload = msg.payload;
                        const params = payload.params || {};
                        const scheduleId = params.scheduleId;
                        if (!scheduleId) {
                            node.error("Missing scheduleId in schedule-disable-by-backend RPC command");
                            node.status({ fill: "red", shape: "ring", text: "Missing scheduleId" });
                            done(new Error("Missing scheduleId"));
                            return;
                        }
                        const schedules = await scheduleService.getDueSchedules();
                        const schedule = schedules.find(s => s.name === scheduleId);
                        if (!schedule) {
                            debugLog(`Schedule with id ${scheduleId} not found`);
                            node.status({ fill: "yellow", shape: "ring", text: "Schedule not found" });
                            send(msg);
                            done();
                            return;
                        }
                        if (schedule.status === "running") {
                            // Clear timestamp when schedule is disabled via RPC
                            const lastCheckTimestamps = globalContext.get("scheduleLastCheckTimestamps") || {};
                            delete lastCheckTimestamps[schedule.name];
                            globalContext.set("scheduleLastCheckTimestamps", lastCheckTimestamps);
                            const { holdingCommands, coilCommands, configParameters } = scheduleService.mapScheduleToModbus(schedule);
                            const activeCommands = scheduleService.getActiveCommands(schedule.name);
                            // Publish configuration parameters if any
                            if (configParameters && configParameters.length > 0) {
                                for (const configParam of configParameters) {
                                    try {
                                        await (0, resilience_utils_1.executeWithTimeout)(() => scheduleService.publishConfigUpdate(thingsboardClient, emqxClient, configParam), SIDE_EFFECT_TIMEOUT_MS, `Config publish ${configParam.key} timed out after ${SIDE_EFFECT_TIMEOUT_MS}ms`);
                                        debugLog(`Published config parameter: ${configParam.key}=${configParam.value} for schedule ${schedule.name}`);
                                    }
                                    catch (error) {
                                        node.error(`Failed to publish config parameter ${configParam.key}: ${error.message}`);
                                    }
                                }
                            }
                            // Reset time_valve_ and set_flow keys
                            const holdingRegisters = scheduleService.getAllModbusHoldingRegisters();
                            debugLog(`debug holdingRegisters: ${JSON.stringify(holdingRegisters)}`);
                            const extraResetKeys = Object.entries(holdingRegisters)
                                .filter(([key, _]) => key.startsWith('time_valve_') || key.startsWith('set_flow'))
                                .map(([key, address]) => ({
                                key,
                                value: 0,
                                fc: 6,
                                unitid: modbusUnitId,
                                address: Number(address),
                                quantity: 1
                            }));
                            const activeCmdKey = (cmd) => (0, schedule_board_routing_1.commandTargetKey)(cmd);
                            const activeCmdSet = new Set([...activeCommands, ...holdingCommands, ...coilCommands].map(activeCmdKey));
                            const extraResetCommands = scheduleService.annotateBoards(extraResetKeys).filter(cmd => !activeCmdSet.has(activeCmdKey(cmd)));
                            const allResetCommands = scheduleService.mergeValveProgramOffCommand([...activeCommands, ...holdingCommands, ...coilCommands, ...extraResetCommands]);
                            const rpcRunId = (0, uuid_1.v4)();
                            let rpcReport = {
                                runId: rpcRunId,
                                action: 'end',
                                scheduleId: schedule.name,
                                steps: [],
                            };
                            if (allResetCommands.length > 0) {
                                const resetResult = await scheduleService.resetModbusCommands(modbusClient, allResetCommands, schedule, true, { runId: rpcRunId });
                                rpcReport = resetResult.report;
                                if (rpcReport.linkLost && activeCommands.length + holdingCommands.length + coilCommands.length > 0) {
                                    linkLoss.finishFailed(schedule, allResetCommands);
                                }
                                scheduleService.clearActiveCommands(schedule.name);
                                debugLog(`Cleared active commands for schedule ${schedule.name} via RPC`);
                            }
                            const statusChanged = hasStatusChanged(schedule.name, "finished");
                            schedule.status = "finished";
                            schedule.enable = 0;
                            const resetConfigValues = scheduleService.clearScheduleConfigValues(schedule.name);
                            await scheduleService.updateScheduleStatus(schedule, "finished");
                            clearStatusHistory(schedule.name);
                            const resetCoilCommands = allResetCommands.filter(cmd => cmd.fc === 5).map(cmd => (Object.assign(Object.assign({}, cmd), { value: false })));
                            const resetHoldingCommands = allResetCommands.filter(cmd => cmd.fc === 6).map(cmd => (Object.assign(Object.assign({}, cmd), { value: 0 })));
                            if (statusChanged) {
                                await sideEffect(`end notification ${schedule.name}`, () => rpcReport.linkLost
                                    ? scheduleService.sendLinkLostNotification(schedule, 'end')
                                    : scheduleService.sendNotificationToBackend(schedule, 'end', true));
                                await sideEffect(`schedule log ${schedule.name}`, () => scheduleService.syncScheduleLog(schedule, true));
                                try {
                                    await sideEffect(`schedule telemetry ${schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, schedule, 'end', {
                                        holdingCommands: (0, schedule_execution_types_1.confirmedCommands)(rpcReport, resetHoldingCommands),
                                        coilCommands: (0, schedule_execution_types_1.confirmedCommands)(rpcReport, resetCoilCommands),
                                    }, resetConfigValues));
                                }
                                catch (telemetryError) {
                                    debugLog(`Failed to publish RPC disable telemetry: ${telemetryError.message}`);
                                }
                                try {
                                    await sideEffect(`end audit ${schedule.name}`, () => (0, schedule_side_effects_1.emitEndSideEffects)(scheduleService, schedule, rpcReport, { tb: thingsboardClient, emqx: emqxClient }, { holdingCommands: resetHoldingCommands, coilCommands: resetCoilCommands }));
                                }
                                catch (auditError) {
                                    debugLog(`Failed to publish audit log for RPC disable: ${auditError.message}`);
                                }
                            }
                            else {
                                for (const outcome of (0, schedule_execution_types_1.failedOutcomes)(rpcReport)) {
                                    await sideEffect(`verify-fail notification ${schedule.name}`, () => scheduleService.sendKeyVerifyFailNotification(schedule, 'end', outcome));
                                }
                            }
                        }
                        else {
                            debugLog(`Schedule id: ${schedule.name}, label: ${schedule.label} is not running, only disabling`);
                            schedule.enable = 0;
                            await scheduleService.updateScheduleStatus(schedule, schedule.status);
                        }
                        node.status({ fill: "green", shape: "dot", text: "RPC processed" });
                        send(msg);
                        done();
                        return;
                    }
                    // Handle RPC command: confirm-devices-off
                    // User manually confirms that devices have been turned off (for recovery from stuck 'running' status)
                    if (msg.payload && typeof msg.payload === 'object' && 'method' in msg.payload && msg.payload.method === "confirm-devices-off") {
                        const payload = msg.payload;
                        const params = payload.params || {};
                        const scheduleId = params.scheduleId;
                        const verifyDevices = params.verifyDevices !== false; // Default to true
                        if (!scheduleId) {
                            node.error("Missing scheduleId in confirm-devices-off RPC command");
                            node.status({ fill: "red", shape: "ring", text: "Missing scheduleId" });
                            done(new Error("Missing scheduleId"));
                            return;
                        }
                        const schedules = await scheduleService.getDueSchedules();
                        const schedule = schedules.find(s => s.name === scheduleId);
                        if (!schedule) {
                            debugLog(`Schedule with id ${scheduleId} not found`);
                            node.status({ fill: "yellow", shape: "ring", text: "Schedule not found" });
                            send(msg);
                            done();
                            return;
                        }
                        if (schedule.status !== "running") {
                            node.warn(`Schedule ${scheduleId} is not running (status: ${schedule.status})`);
                            node.status({ fill: "yellow", shape: "ring", text: "Not running" });
                            send(msg);
                            done();
                            return;
                        }
                        let confirmSuccess = true;
                        // If verifyDevices is true, read Modbus to confirm devices are actually OFF
                        if (verifyDevices) {
                            const activeCommands = scheduleService.getActiveCommands(schedule.name);
                            if (activeCommands.length > 0) {
                                for (const cmd of activeCommands) {
                                    try {
                                        let readResult;
                                        let currentValue;
                                        if (cmd.fc === 5) {
                                            readResult = await (await scheduleService.clientFor(cmd, modbusClient)).readCoils(cmd.address, 1);
                                            currentValue = Boolean(readResult.data[0]);
                                            if (currentValue !== false) {
                                                confirmSuccess = false;
                                                node.warn(`⚠️ Device at coil ${cmd.address} (${cmd.key}) is still ON`);
                                            }
                                        }
                                        else if (cmd.fc === 6) {
                                            readResult = await (await scheduleService.clientFor(cmd, modbusClient)).readHoldingRegisters(cmd.address, 1);
                                            currentValue = Number(readResult.data[0]);
                                            if (currentValue !== 0) {
                                                confirmSuccess = false;
                                                node.warn(`⚠️ Register at ${cmd.address} (${cmd.key}) is still ${currentValue}`);
                                            }
                                        }
                                    }
                                    catch (error) {
                                        node.error(`Error verifying device status: ${error.message}`);
                                        confirmSuccess = false;
                                    }
                                }
                            }
                        }
                        if (confirmSuccess) {
                            // Update status to finished
                            schedule.status = "finished";
                            schedule.enable = 0;
                            // Reset config key values to falsy defaults and get the reset values for telemetry
                            const resetConfigValues = scheduleService.clearScheduleConfigValues(schedule.name);
                            scheduleService.clearActiveCommands(schedule.name);
                            await scheduleService.updateScheduleStatus(schedule, "finished");
                            // Clear status history after successful finish so next run will trigger notification
                            clearStatusHistory(schedule.name);
                            // Send success notification
                            await sideEffect(`end notification ${schedule.name}`, () => scheduleService.sendNotificationToBackend(schedule, 'end', true));
                            await sideEffect(`schedule log ${schedule.name}`, () => scheduleService.syncScheduleLog(schedule, true));
                            // Publish telemetry for manual recovery (all config values cleared)
                            try {
                                const activeCommands = scheduleService.getActiveCommands(schedule.name);
                                const resetCoilCommands = activeCommands.filter(cmd => cmd.fc === 5).map(cmd => (Object.assign(Object.assign({}, cmd), { value: false })));
                                const resetHoldingCommands = activeCommands.filter(cmd => cmd.fc === 6).map(cmd => (Object.assign(Object.assign({}, cmd), { value: 0 })));
                                await sideEffect(`schedule telemetry ${schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, schedule, 'end', { holdingCommands: resetHoldingCommands, coilCommands: resetCoilCommands }, resetConfigValues));
                            }
                            catch (telemetryError) {
                                debugLog(`Failed to publish manual recovery telemetry: ${telemetryError.message}`);
                            }
                            node.warn(`✅ MANUAL RECOVERY: Schedule ${schedule.name} confirmed OFF and set to finished`);
                            node.status({ fill: "green", shape: "dot", text: "Confirmed OFF" });
                        }
                        else {
                            node.warn(`❌ MANUAL RECOVERY FAILED: Some devices are still ON for ${schedule.name}`);
                            node.status({ fill: "red", shape: "ring", text: "Devices still ON" });
                        }
                        send(msg);
                        done();
                        return;
                    }
                    // Handle RPC command: control (general Modbus control)
                    if (msg.payload && typeof msg.payload === 'object' && 'method' in msg.payload) {
                        const payload = msg.payload;
                        if (payload.method === "control" && payload.params) {
                            const results = [];
                            for (const [key, value] of Object.entries(payload.params)) {
                                if (key === 'scheduleId')
                                    continue;
                                const result = scheduleService.processRpcControlCommand(key, value);
                                results.push(Object.assign({ key }, result));
                                if (result.success && result.action === 'config') {
                                    debugLog(`RPC control: ${key}=${value} stored in configKeyValues`);
                                }
                                else if (result.success && result.action === 'modbus') {
                                    debugLog(`RPC control: ${key}=${value} should be handled by modbus (address: ${(_a = result.result) === null || _a === void 0 ? void 0 : _a.address})`);
                                }
                                else {
                                    node.error(`RPC control failed for ${key}=${value}`);
                                }
                            }
                            const responseMsg = Object.assign(Object.assign({}, msg), { payload: {
                                    method: payload.method,
                                    results: results,
                                    timestamp: Date.now()
                                } });
                            node.status({ fill: "green", shape: "dot", text: "RPC control processed" });
                            send(responseMsg);
                            done();
                            return;
                        }
                        debugLog(`Unknown RPC method: ${payload.method}`);
                        return null;
                    }
                    const schedules = await scheduleService.getDueSchedules();
                    // Run hourly cleanup of stale status history entries
                    cleanStaleStatusHistory();
                    // Hand-over order: finish schedules that are no longer due BEFORE starting new ones.
                    // The DB returns rows grouped by plan id, so a day program ending at 17:00 could be finished
                    // after the night program starting at 17:00 and reset the night's config keys to 0.
                    const dueById = new Map(schedules.map((s) => [s.name, scheduleService.isScheduleDue(s)]));
                    let configChangedThisTick = false;
                    const endsFirst = (s) => (s.status === "running" && !dueById.get(s.name) ? 0 : 1);
                    schedules.sort((a, b) => endsFirst(a) - endsFirst(b));
                    // OFF commands lost with the link go out before anything is started
                    for (const off of await linkLoss.flushOwedOff(modbusClient, (name) => dueById.get(name) === true)) {
                        node.warn(`🔌 LINK BACK: OFF of ${off.schedule.name} sent ${Math.round(off.lateMs / 1000)}s after the link was lost`);
                        const confirmed = (0, schedule_execution_types_1.confirmedCommands)(off.report, off.commands);
                        await sideEffect(`late OFF telemetry ${off.schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, off.schedule, 'end', {
                            holdingCommands: confirmed.filter(cmd => cmd.fc === 6).map(cmd => (Object.assign(Object.assign({}, cmd), { value: 0 }))),
                            coilCommands: confirmed.filter(cmd => cmd.fc === 5).map(cmd => (Object.assign(Object.assign({}, cmd), { value: false }))),
                        }));
                    }
                    // A start that could not reach the board: never shown as running, reported once per time window
                    const reportLostStart = async (schedule, commands, mayBeOn, report) => {
                        const firstInWindow = linkLoss.startFailed(schedule, commands, mayBeOn);
                        clearStatusHistory(schedule.name);
                        if (!firstInWindow)
                            return;
                        node.error(`🔌 START FAILED: ${schedule.name} | ${schedule.label} | link to the board is lost, retrying while the program is due`);
                        await sideEffect(`link lost notification ${schedule.name}`, () => scheduleService.sendLinkLostNotification(schedule, 'start'));
                        await sideEffect(`start audit ${schedule.name}`, () => scheduleService.publishAuditLog(thingsboardClient, emqxClient, schedule, 'start', { holdingCommands: commands.filter(cmd => cmd.fc === 6), coilCommands: commands.filter(cmd => cmd.fc === 5) }, false, schedule_link_1.LINK_LOST_REASON, { runId: report === null || report === void 0 ? void 0 : report.runId, steps: report === null || report === void 0 ? void 0 : report.steps }));
                    };
                    for (const schedule of schedules) {
                        if ((0, schedule_tick_guard_1.isScheduleTransitionInFlight)(globalContext, schedule.name)) {
                            debugLog(`Skip ${schedule.name}: start/finish already in flight`);
                            continue;
                        }
                        const isDue = (_b = dueById.get(schedule.name)) !== null && _b !== void 0 ? _b : scheduleService.isScheduleDue(schedule);
                        // POWER OUTAGE RECOVERY: Check if schedule is marked "running" but has no active commands
                        // This happens after power outage when activeModbusCommands was cleared on startup.
                        // Config-only schedules never store commands, so only count writes START would make.
                        const existingActiveCommands = scheduleService.getActiveCommands(schedule.name);
                        const isStaleRunningStatus = isDue && (0, schedule_tick_guard_1.isStaleRunningSchedule)(schedule.status, existingActiveCommands.length, () => scheduleService.hasWritableModbusCommands(schedule));
                        if (isStaleRunningStatus && isDue) {
                            node.warn(`🔄 POWER RECOVERY: Schedule ${schedule.name} marked as "running" but no active commands - restarting`);
                        }
                        if (isDue && (schedule.status !== "running" || isStaleRunningStatus)) {
                            if (!(0, schedule_tick_guard_1.tryBeginScheduleTransition)(globalContext, schedule.name, "start")) {
                                debugLog(`Skip start for ${schedule.name}: transition already in flight`);
                                continue;
                            }
                            try {
                                const permission = await linkLoss.mayStart(modbusClient, schedule);
                                if (permission !== 'yes') {
                                    if (permission === 'link_down') {
                                        const planned = scheduleService.mapScheduleToModbus(schedule, { dryRun: true });
                                        await reportLostStart(schedule, [...planned.holdingCommands, ...planned.coilCommands], isStaleRunningStatus);
                                    }
                                    if (isStaleRunningStatus)
                                        await scheduleService.updateScheduleStatus(schedule, "finished");
                                    continue;
                                }
                                const statusChanged = hasStatusChanged(schedule.name, "running");
                                const holdingRegisters = scheduleService.getAllModbusHoldingRegisters();
                                let actionObj = {};
                                if (typeof schedule.action === 'string' && schedule.action.trim() !== '') {
                                    try {
                                        actionObj = JSON.parse(schedule.action);
                                    }
                                    catch (err) { /* ignore parse error */ }
                                }
                                else if (typeof schedule.action === 'object' && schedule.action !== null) {
                                    actionObj = schedule.action;
                                }
                                const resetKeys = Object.entries(holdingRegisters)
                                    .filter(([key, _]) => (key.startsWith('time_valve_') || key.startsWith('set_flow')) && (!actionObj[key] || actionObj[key] === 0))
                                    .map(([key, address]) => ({
                                    key,
                                    value: 0,
                                    fc: 6,
                                    unitid: modbusUnitId,
                                    address: Number(address),
                                    quantity: 1
                                }));
                                const startRunId = (0, uuid_1.v4)();
                                let unusedResetSteps = [];
                                let linkLostBeforeStart = false;
                                if (resetKeys.length > 0) {
                                    const unusedReset = await scheduleService.resetModbusCommands(modbusClient, resetKeys, schedule, false, { runId: startRunId, unusedHoldingReset: true });
                                    unusedResetSteps = unusedReset.report.steps;
                                    linkLostBeforeStart = unusedReset.report.linkLost === true;
                                }
                                const { holdingCommands, coilCommands, configParameters } = scheduleService.mapScheduleToModbus(schedule);
                                if (configParameters && configParameters.length > 0)
                                    configChangedThisTick = true;
                                const publishedConfigParams = [];
                                if (configParameters && configParameters.length > 0) {
                                    // Clear dedup cache for config keys to ensure publish goes through
                                    scheduleService.clearPublishedValueCacheForKeys(configParameters.map(cp => cp.key));
                                    for (const configParam of configParameters) {
                                        try {
                                            await (0, resilience_utils_1.executeWithTimeout)(() => scheduleService.publishConfigUpdate(thingsboardClient, emqxClient, configParam), SIDE_EFFECT_TIMEOUT_MS, `Config publish ${configParam.key} timed out after ${SIDE_EFFECT_TIMEOUT_MS}ms`);
                                            publishedConfigParams.push(configParam);
                                            debugLog(`Published config parameter: ${configParam.key}=${configParam.value} for schedule ${schedule.name}`);
                                        }
                                        catch (error) {
                                            node.error(`Failed to publish config parameter ${configParam.key}: ${error.message}`);
                                        }
                                    }
                                }
                                if (await scheduleService.canExecuteCommands(schedule.name, holdingCommands, coilCommands)) {
                                    await scheduleService.updateScheduleStatus(schedule, "running");
                                    const startReport = await scheduleService.executeModbusCommands(modbusClient, { holdingCommands, coilCommands }, schedule, { runId: startRunId, linkLost: linkLostBeforeStart });
                                    if (publishedConfigParams.length > 0) {
                                        startReport.steps = [(0, schedule_side_effects_1.configParamsToStep)(publishedConfigParams), ...startReport.steps];
                                    }
                                    if (unusedResetSteps.length > 0) {
                                        startReport.steps = [...unusedResetSteps, ...startReport.steps];
                                    }
                                    if (startReport.linkLost) {
                                        const clearedConfig = scheduleService.clearScheduleConfigValues(schedule.name);
                                        await scheduleService.updateScheduleStatus(schedule, "finished");
                                        await reportLostStart(schedule, [...holdingCommands, ...coilCommands], isStaleRunningStatus || (0, schedule_link_loss_1.mayHaveSwitchedOn)(startReport), startReport);
                                        await sideEffect(`config reset ${schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, schedule, 'end', { holdingCommands: [], coilCommands: [] }, clearedConfig));
                                        continue;
                                    }
                                    linkLoss.started(schedule.name);
                                    scheduleService.applyStartCommandStore(schedule.name, [...holdingCommands, ...coilCommands]);
                                    if (statusChanged) {
                                        await sideEffect(`start notification ${schedule.name}`, () => scheduleService.sendNotificationToBackend(schedule, 'start', true));
                                        await sideEffect(`schedule log ${schedule.name}`, () => scheduleService.syncScheduleLog(schedule, true));
                                        try {
                                            const configValuesForTelemetry = {};
                                            for (const cp of configParameters) {
                                                configValuesForTelemetry[cp.key] = cp.value;
                                            }
                                            await sideEffect(`schedule telemetry ${schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, schedule, 'start', {
                                                holdingCommands: (0, schedule_execution_types_1.confirmedCommands)(startReport, holdingCommands),
                                                coilCommands: (0, schedule_execution_types_1.confirmedCommands)(startReport, coilCommands),
                                            }, configValuesForTelemetry));
                                        }
                                        catch (telemetryError) {
                                            debugLog(`Failed to publish schedule start telemetry: ${telemetryError.message}`);
                                        }
                                        try {
                                            await sideEffect(`start audit ${schedule.name}`, () => (0, schedule_side_effects_1.emitStartSideEffects)(scheduleService, schedule, startReport, { tb: thingsboardClient, emqx: emqxClient }, { holdingCommands, coilCommands }));
                                        }
                                        catch (auditError) {
                                            debugLog(`Failed to publish audit log for schedule start: ${auditError.message}`);
                                        }
                                    }
                                    else {
                                        for (const outcome of (0, schedule_execution_types_1.failedOutcomes)(startReport)) {
                                            await sideEffect(`verify-fail notification ${schedule.name}`, () => scheduleService.sendKeyVerifyFailNotification(schedule, 'start', outcome));
                                        }
                                    }
                                }
                            }
                            finally {
                                (0, schedule_tick_guard_1.endScheduleTransition)(globalContext, schedule.name);
                            }
                        }
                        else if (schedule.status === "running" && isDue) {
                            // Schedule still running and still due — no action needed
                        }
                        else if (schedule.status === "running" && (0, schedule_eligibility_1.isOrphanRunningSchedule)(schedule, existingActiveCommands.length, () => scheduleService.hasWritableModbusCommands(schedule))) {
                            // Left "running" while it was disabled or deleted (e.g. deleted mid-run on an older release).
                            // This process never started it, so do not write OFF to outputs another schedule may own now.
                            node.warn(`🧹 ORPHAN RUNNING: ${schedule.name} is disabled or deleted and not started by this run; marking finished without touching outputs`);
                            await scheduleService.markScheduleFinishedLocally(schedule);
                            clearStatusHistory(schedule.name);
                        }
                        else if (schedule.status === "running" && !isDue) {
                            if (!(0, schedule_tick_guard_1.tryBeginScheduleTransition)(globalContext, schedule.name, "finish")) {
                                debugLog(`Skip finish for ${schedule.name}: transition already in flight`);
                                continue;
                            }
                            try {
                                const lastCheckTimestamps = globalContext.get("scheduleLastCheckTimestamps") || {};
                                delete lastCheckTimestamps[schedule.name];
                                globalContext.set("scheduleLastCheckTimestamps", lastCheckTimestamps);
                                const activeCommands = scheduleService.getActiveCommands(schedule.name);
                                const holdingRegisters = scheduleService.getAllModbusHoldingRegisters();
                                const extraResetKeys = Object.entries(holdingRegisters)
                                    .filter(([key, _]) => key.startsWith('time_valve_') || key.startsWith('set_flow'))
                                    .map(([key, address]) => ({
                                    key,
                                    value: 0,
                                    fc: 6,
                                    unitid: modbusUnitId,
                                    address: Number(address),
                                    quantity: 1
                                }));
                                const activeCmdKey = (cmd) => (0, schedule_board_routing_1.commandTargetKey)(cmd);
                                const activeCmdSet = new Set(activeCommands.map(activeCmdKey));
                                const extraResetCommands = scheduleService.annotateBoards(extraResetKeys).filter(cmd => !activeCmdSet.has(activeCmdKey(cmd)));
                                const allResetCommands = scheduleService.mergeValveProgramOffCommand([...activeCommands, ...extraResetCommands]);
                                const finishRunId = (0, uuid_1.v4)();
                                let finishReport = {
                                    runId: finishRunId,
                                    action: 'end',
                                    scheduleId: schedule.name,
                                    steps: [],
                                };
                                if (allResetCommands.length > 0) {
                                    const resetResult = await scheduleService.resetModbusCommands(modbusClient, allResetCommands, schedule, true, { runId: finishRunId });
                                    finishReport = resetResult.report;
                                }
                                if (finishReport.linkLost && activeCommands.length > 0) {
                                    node.error(`🔌 OFF NOT SENT: ${schedule.name} | ${schedule.label} | link to the board is lost, repeating when it is back`);
                                    linkLoss.finishFailed(schedule, allResetCommands);
                                }
                                scheduleService.clearActiveCommands(schedule.name);
                                const statusChanged = hasStatusChanged(schedule.name, "finished");
                                const resetConfigValues = scheduleService.clearScheduleConfigValues(schedule.name);
                                if (Object.keys(resetConfigValues).length > 0)
                                    configChangedThisTick = true;
                                await scheduleService.updateScheduleStatus(schedule, "finished");
                                clearStatusHistory(schedule.name);
                                const resetCoilCommands = allResetCommands.filter(cmd => cmd.fc === 5).map(cmd => (Object.assign(Object.assign({}, cmd), { value: false })));
                                const resetHoldingCommands = allResetCommands.filter(cmd => cmd.fc === 6).map(cmd => (Object.assign(Object.assign({}, cmd), { value: 0 })));
                                if (statusChanged) {
                                    await sideEffect(`end notification ${schedule.name}`, () => finishReport.linkLost
                                        ? scheduleService.sendLinkLostNotification(schedule, 'end')
                                        : scheduleService.sendNotificationToBackend(schedule, 'end', true));
                                    await sideEffect(`schedule log ${schedule.name}`, () => scheduleService.syncScheduleLog(schedule, true));
                                    try {
                                        await sideEffect(`schedule telemetry ${schedule.name}`, () => scheduleService.publishScheduleTelemetry(thingsboardClient, emqxClient, schedule, 'end', {
                                            holdingCommands: (0, schedule_execution_types_1.confirmedCommands)(finishReport, resetHoldingCommands),
                                            coilCommands: (0, schedule_execution_types_1.confirmedCommands)(finishReport, resetCoilCommands),
                                        }, resetConfigValues));
                                    }
                                    catch (telemetryError) {
                                        debugLog(`Failed to publish schedule end telemetry: ${telemetryError.message}`);
                                    }
                                    try {
                                        await sideEffect(`end audit ${schedule.name}`, () => (0, schedule_side_effects_1.emitEndSideEffects)(scheduleService, schedule, finishReport, { tb: thingsboardClient, emqx: emqxClient }, { holdingCommands: resetHoldingCommands, coilCommands: resetCoilCommands }));
                                    }
                                    catch (auditError) {
                                        debugLog(`Failed to publish audit log for schedule end: ${auditError.message}`);
                                    }
                                }
                                else {
                                    for (const outcome of (0, schedule_execution_types_1.failedOutcomes)(finishReport)) {
                                        await sideEffect(`verify-fail notification ${schedule.name}`, () => scheduleService.sendKeyVerifyFailNotification(schedule, 'end', outcome));
                                    }
                                }
                            }
                            finally {
                                (0, schedule_tick_guard_1.endScheduleTransition)(globalContext, schedule.name);
                            }
                        }
                        else {
                            debugLog(`Schedule ${schedule.name} skipped (status: ${schedule.status}, due: ${isDue})`);
                        }
                    }
                    // Keep ThingsBoard/app in line with the config the controllers really use. A program hand-over publishes
                    // reset zeros and new values within the same second over two connections and ThingsBoard keeps whichever
                    // arrives last, so the app could show 0s/"Manual" while the gateway runs the right values.
                    const lastSnapshot = Number(globalContext.get("configSnapshotLastPublished") || 0);
                    if (configChangedThisTick || Date.now() - lastSnapshot >= CONFIG_SNAPSHOT_INTERVAL_MS) {
                        globalContext.set("configSnapshotLastPublished", Date.now());
                        const reason = configChangedThisTick ? "program change" : "periodic";
                        setTimeout(() => {
                            scheduleService.publishConfigSnapshot(thingsboardClient, emqxClient, reason)
                                .catch((e) => debugLog(`Config snapshot failed: ${e.message}`));
                        }, configChangedThisTick ? CONFIG_SNAPSHOT_DELAY_MS : 0);
                    }
                    // AUTO-RECOVERY: Check for stuck 'running' schedules and try to recover
                    // This runs on every input trigger and handles cases where reset failed but devices were manually turned off
                    try {
                        const recoverableSchedules = schedules.filter((schedule) => !(0, schedule_tick_guard_1.isScheduleTransitionInFlight)(globalContext, schedule.name));
                        await scheduleService.checkAndRecoverStuckSchedules(modbusClient, recoverableSchedules);
                    }
                    catch (error) {
                        debugLog(`Error in recovery check: ${error.message}`);
                    }
                    const enabledScheduleIds = schedules.map(s => s.name);
                    for (const scheduleId in activeModbusCommands) {
                        if (!enabledScheduleIds.includes(scheduleId)) {
                            const commands = activeModbusCommands[scheduleId];
                            const { allSuccessful: resetSuccess } = await scheduleService.resetModbusCommands(modbusClient, commands);
                            if (resetSuccess) {
                                scheduleService.clearActiveCommands(scheduleId);
                                debugLog(`Cleaned up stale commands for schedule ${scheduleId} (not in enabled schedules)`);
                            }
                            else {
                                debugLog(`Failed to reset commands for ${scheduleId}, retaining in activeModbusCommands`);
                            }
                        }
                    }
                    const statusHistory = globalContext.get("scheduleStatusHistory") || {};
                    for (const scheduleId in statusHistory) {
                        if (!enabledScheduleIds.includes(scheduleId)) {
                            delete statusHistory[scheduleId];
                            debugLog(`Cleaned up status history for disabled schedule ${scheduleId}`);
                        }
                    }
                    globalContext.set("scheduleStatusHistory", statusHistory);
                    node.status({ fill: "green", shape: "dot", text: "Schedules processed" });
                    send(msg);
                    done();
                }
                catch (err) {
                    node.error("Error processing schedules: " + err.message);
                    node.status({ fill: "red", shape: "ring", text: "Processing error" });
                    done(err);
                }
            }).catch(() => {
                // Only the tick watchdog rejects here (the tick catches its own errors); onJobTimeout reported it.
            });
        });
        node.on("close", function (done) {
            // Release Modbus client (multi-board aware)
            if (isMultiBoardMode && currentBoardId) {
                client_registry_1.default.releaseClientV2("modbus-board", node, currentBoardId);
            }
            else {
                client_registry_1.default.releaseClientV2("modbus", node);
            }
            client_registry_1.default.releaseClient("thingsboard", node);
            client_registry_1.default.releaseClient("local", node);
            done();
        });
    }
    RED.nodes.registerType("viis-schedule-executor", ScheduleExecutorNode);
};
