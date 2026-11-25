"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const client_registry_1 = __importDefault(require("../../core/client-registry"));
const luoi_mapping_handler_1 = require("./luoi-mapping-handler");
const rpcHandler_1 = require("./handlers/rpcHandler");
const fertigation_start_sequence_1 = require("../shared/fertigation-start-sequence");
const messageHandler_1 = require("./handlers/messageHandler");
const configService_1 = require("./services/configService");
const mqttService_1 = require("./services/mqttService");
const modbusService_1 = require("./services/modbusService");
const validationService_1 = require("./services/validationService");
const logger_1 = require("./utils/logger");
const scaling_1 = require("./utils/scaling");
const diagnostic_logger_1 = require("../../core/observability/diagnostic-logger");
const runtime_1 = require("../../core/observability/runtime");
const trace_context_1 = require("../../core/observability/trace-context");
const rpc_mqtt_ingress_1 = require("./rpc-mqtt-ingress");
const global_context_helper_1 = require("../../ultils/global-context-helper");
const constants_1 = require("./constants");
module.exports = function (RED) {
    function ViisRpcControlNode(config) {
        var _a;
        RED.nodes.createNode(this, config);
        const node = this;
        // Initialize logger
        const logger = new logger_1.Logger(node);
        const diagnostic = new diagnostic_logger_1.DiagnosticLogger(node, "viis-rpc-control");
        const nodeInstanceId = (0, trace_context_1.createId)();
        // Get contexts
        const flowContext = node.context().flow;
        const globalContext = node.context().global;
        // Initialize GlobalContextHelper
        const globalHelper = new global_context_helper_1.GlobalContextHelper(node.context());
        // Create service options
        const serviceOptions = {
            node,
            flowContext,
            globalContext,
        };
        // Track current Modbus config for hot-reload detection
        let currentModbusConfig = null;
        let configCheckInterval = null;
        let currentBoardId = config.boardId;
        let acquiredBoardId;
        let isMultiBoardMode = false;
        let modbusClient;
        let mqttClient;
        let mqttService;
        let messageHandler;
        let rpcHandler;
        let initPhase = "created";
        let handlerAttached = false;
        let inputHandlerAttached = false;
        let subscriptionState = "unknown";
        let subscriptionRetryInterval = null;
        let subscriptionRecoveryTimeout = null;
        let recoveryStatusListener;
        let subscriptionAttemptInProgress = false;
        let lastReceivedAt;
        let lastRpcStartedAt;
        let lastExecutionFinishedAt;
        let lastPublishAcknowledgedAt;
        let deviceIdForDiag;
        let nextHealthAt = Date.now() + (Number(process.env.VIIS_DIAGNOSTICS_HEALTH_INTERVAL_MS) || 30000);
        const healthIntervalMs = Number(process.env.VIIS_DIAGNOSTICS_HEALTH_INTERVAL_MS) || 30000;
        const healthTimer = setInterval(() => {
            var _a, _b, _c, _d, _e, _f, _g, _h, _j;
            const now = Date.now();
            const state = ((_a = mqttClient === null || mqttClient === void 0 ? void 0 : mqttClient.getDiagnosticStatus) === null || _a === void 0 ? void 0 : _a.call(mqttClient)) || ((_b = mqttClient === null || mqttClient === void 0 ? void 0 : mqttClient.getConnectionState) === null || _b === void 0 ? void 0 : _b.call(mqttClient));
            const modbusState = (_c = modbusClient === null || modbusClient === void 0 ? void 0 : modbusClient.getDiagnosticStatus) === null || _c === void 0 ? void 0 : _c.call(modbusClient);
            diagnostic.emit("info", "rpc.health_snapshot", {
                nodeInstanceId,
                deviceId: deviceIdForDiag,
                initPhase,
                handlerAttached,
                subscriptionState,
                mqtt: mqttClient ? {
                    clientId: state === null || state === void 0 ? void 0 : state.clientId,
                    connected: Boolean((_d = mqttClient.isConnected) === null || _d === void 0 ? void 0 : _d.call(mqttClient)),
                    reconnectAttempts: state === null || state === void 0 ? void 0 : state.reconnectAttempts,
                    circuitBreakerOpen: state === null || state === void 0 ? void 0 : state.circuitBreakerOpen,
                    queue: (state === null || state === void 0 ? void 0 : state.queue) || ((_e = mqttClient.getQueueStatus) === null || _e === void 0 ? void 0 : _e.call(mqttClient)),
                } : { initialized: false },
                modbus: modbusState || {
                    initialized: Boolean(modbusClient),
                    connected: Boolean((_f = modbusClient === null || modbusClient === void 0 ? void 0 : modbusClient.isConnectedCheck) === null || _f === void 0 ? void 0 : _f.call(modbusClient)),
                },
                rpc: (_g = rpcHandler === null || rpcHandler === void 0 ? void 0 : rpcHandler.getDiagnosticStatus) === null || _g === void 0 ? void 0 : _g.call(rpcHandler),
                publish: (_h = mqttService === null || mqttService === void 0 ? void 0 : mqttService.getDiagnosticStatus) === null || _h === void 0 ? void 0 : _h.call(mqttService),
                lastReceivedAt,
                lastRpcStartedAt,
                lastExecutionFinishedAt,
                lastPublishAcknowledgedAt: ((_j = mqttService === null || mqttService === void 0 ? void 0 : mqttService.getDiagnosticStatus) === null || _j === void 0 ? void 0 : _j.call(mqttService).lastPublishAcknowledgedAt) || lastPublishAcknowledgedAt,
                eventLoopDriftMs: Math.max(0, now - nextHealthAt),
                diagnosticSink: (0, runtime_1.getDiagnosticRuntime)().getStatus(),
            });
            nextHealthAt = now + healthIntervalMs;
        }, healthIntervalMs);
        (_a = healthTimer.unref) === null || _a === void 0 ? void 0 : _a.call(healthTimer);
        node.on("close", () => {
            clearInterval(healthTimer);
            initPhase = "closed";
            diagnostic.emit("info", "node.closed", { nodeInstanceId, handlerAttached, subscriptionState });
        });
        // Helper function to read fresh Modbus config from global context
        const readModbusConfig = () => {
            // Check for multi-board configuration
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
                        logger.error(`Invalid MODBUS_BOARDS type: ${typeof boardsConfig}`);
                        boards = null;
                    }
                    if (Array.isArray(boards) && boards.length > 0) {
                        // Multi-board mode
                        return {
                            mode: 'multi',
                            boards: boards,
                            defaultBoard: globalHelper.getEnvVar('MODBUS_DEFAULT_BOARD', boards[0].id)
                        };
                    }
                }
                catch (e) {
                    logger.error(`Failed to parse MODBUS_BOARDS: ${e}`);
                }
            }
            // Single-board mode (backward compatible)
            return {
                mode: 'single',
                config: {
                    type: globalHelper.getEnvVar(constants_1.ENV_KEYS.MODBUS_TYPE, constants_1.MODBUS_CONFIG.DEFAULT_TYPE),
                    host: globalHelper.getEnvVar(constants_1.ENV_KEYS.MODBUS_HOST, constants_1.MODBUS_CONFIG.DEFAULT_HOST),
                    tcpPort: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_TCP_PORT, constants_1.MODBUS_CONFIG.DEFAULT_TCP_PORT),
                    serialPort: globalHelper.getEnvVar(constants_1.ENV_KEYS.MODBUS_SERIAL_PORT, constants_1.MODBUS_CONFIG.DEFAULT_SERIAL_PORT),
                    baudRate: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_BAUD_RATE, constants_1.MODBUS_CONFIG.DEFAULT_BAUD_RATE),
                    parity: globalHelper.getEnvVar(constants_1.ENV_KEYS.MODBUS_PARITY, constants_1.MODBUS_CONFIG.DEFAULT_PARITY),
                    unitId: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_UNIT_ID, constants_1.MODBUS_CONFIG.DEFAULT_UNIT_ID),
                    timeout: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_TIMEOUT, constants_1.MODBUS_CONFIG.DEFAULT_TIMEOUT),
                    reconnectInterval: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_RECONNECT_INTERVAL, constants_1.MODBUS_CONFIG.DEFAULT_RECONNECT_INTERVAL),
                    // Board-specific configuration
                    boardType: globalHelper.getEnvVar(constants_1.ENV_KEYS.MODBUS_BOARD_TYPE, constants_1.MODBUS_CONFIG.DEFAULT_BOARD_TYPE),
                    writeTimeout: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_WRITE_TIMEOUT, constants_1.MODBUS_CONFIG.DEFAULT_WRITE_TIMEOUT),
                    readTimeout: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_READ_TIMEOUT, constants_1.MODBUS_CONFIG.DEFAULT_READ_TIMEOUT),
                    connectionTimeout: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_CONNECTION_TIMEOUT, constants_1.MODBUS_CONFIG.DEFAULT_CONNECTION_TIMEOUT),
                    maxRetries: globalHelper.getNumericEnvVar(constants_1.ENV_KEYS.MODBUS_MAX_RETRIES, constants_1.MODBUS_CONFIG.DEFAULT_MAX_RETRIES),
                }
            };
        };
        // Wrap async initialization in IIFE
        (async () => {
            try {
                initPhase = "initializing";
                diagnostic.emit("info", "node.initializing", { nodeInstanceId });
                // Add random delay to stagger initialization when multiple nodes deploy simultaneously
                const initDelay = Math.random() * 2000; // 0-2 seconds
                await new Promise(resolve => setTimeout(resolve, initDelay));
                if (initPhase === "closed")
                    return;
                // Initialize configuration service
                const configService = new configService_1.ConfigService(serviceOptions);
                configService.initializeConfig(config.configKeys, config.scaleConfigs);
                configService.initializeManualOverrides();
                // Initialize validation service
                const validationService = new validationService_1.ValidationService(serviceOptions, configService);
                // Initialize scaling utils
                const scalingUtils = new scaling_1.ScalingUtils(configService, new logger_1.Logger(node, "SCALING"));
                // Load environment configuration
                const deviceId = globalHelper.getEnvVar(constants_1.ENV_KEYS.DEVICE_ID, constants_1.DEFAULTS.DEVICE_ID);
                deviceIdForDiag = deviceId;
                // Initialize Modbus client configuration with board-specific settings
                const configData = readModbusConfig();
                currentModbusConfig = Object.assign({}, configData); // Store for hot-reload detection
                // Auto-detect mode
                if (configData.mode === 'multi') {
                    isMultiBoardMode = true;
                    logger.log(`Multi-board mode detected with ${configData.boards.length} boards`);
                    // Initialize multi-board configuration
                    const multiConfig = {
                        mode: 'multi',
                        defaultBoard: configData.defaultBoard,
                        boards: configData.boards
                    };
                    client_registry_1.default.initializeMultiBoardConfig(multiConfig, node);
                }
                else {
                    isMultiBoardMode = false;
                    const cfg = configData.config;
                    logger.log(`Single-board mode: ${cfg.type} ${cfg.host}:${cfg.tcpPort}`);
                    // Validate single-board configuration
                    if (cfg.type === "TCP" && (!cfg.host || !cfg.tcpPort)) {
                        const error = "Invalid Modbus TCP configuration: host and tcpPort are required";
                        logger.error(error);
                        node.status({ fill: "red", shape: "ring", text: error });
                        return;
                    }
                    if (cfg.type === "RTU" && !cfg.serialPort) {
                        const error = "Invalid Modbus RTU configuration: serialPort is required";
                        logger.error(error);
                        node.status({ fill: "red", shape: "ring", text: error });
                        return;
                    }
                }
                // Initialize MQTT client configuration
                const mqttConfig = config.mqttBroker === "thingsboard"
                    ? {
                        broker: `mqtt://${globalHelper.getEnvVar(constants_1.ENV_KEYS.THINGSBOARD_HOST, constants_1.MQTT_CONFIG.THINGSBOARD.DEFAULT_HOST)}:${globalHelper.getEnvVar(constants_1.ENV_KEYS.THINGSBOARD_PORT, constants_1.MQTT_CONFIG.THINGSBOARD.DEFAULT_PORT)}`,
                        clientId: `node-red-thingsboard-rpc-${Math.random().toString(16).substring(2, 10)}`,
                        username: globalHelper.getEnvVar(constants_1.ENV_KEYS.DEVICE_ACCESS_TOKEN, ""),
                        password: globalHelper.getEnvVar(constants_1.ENV_KEYS.THINGSBOARD_PASSWORD, ""),
                        qos: constants_1.MQTT_CONFIG.THINGSBOARD.QOS,
                    }
                    : {
                        broker: `mqtt://${globalHelper.getEnvVar(constants_1.ENV_KEYS.EMQX_HOST, constants_1.MQTT_CONFIG.LOCAL.DEFAULT_HOST)}:${globalHelper.getEnvVar(constants_1.ENV_KEYS.EMQX_PORT, constants_1.MQTT_CONFIG.LOCAL.DEFAULT_PORT)}`,
                        clientId: `node-red-local-rpc-${Math.random().toString(16).substring(2, 10)}`,
                        username: globalHelper.getEnvVar(constants_1.ENV_KEYS.EMQX_USERNAME, ""),
                        password: globalHelper.getEnvVar(constants_1.ENV_KEYS.EMQX_PASSWORD, ""),
                        qos: constants_1.MQTT_CONFIG.LOCAL.QOS,
                    };
                // Define MQTT topics
                // Always use wildcard for RPC requests to receive all RPC commands
                const subscribeTopic = config.mqttBroker === "thingsboard"
                    ? constants_1.MQTT_CONFIG.THINGSBOARD.SUBSCRIBE_TOPIC // "v1/devices/me/rpc/request/+"
                    : constants_1.MQTT_CONFIG.THINGSBOARD.SUBSCRIBE_TOPIC; // Also use wildcard for local MQTT
                const publishTopic = config.mqttBroker === "thingsboard"
                    ? constants_1.MQTT_CONFIG.THINGSBOARD.PUBLISH_TOPIC
                    : `v1/devices/me/telemetry/${deviceId}`;
                // Initialize clients with better error handling
                try {
                    // Initialize Modbus client
                    logger.log("Initializing Modbus client...");
                    // Determine which client to get based on mode and configuration
                    if (isMultiBoardMode) {
                        const boardToUse = currentBoardId || configData.defaultBoard;
                        acquiredBoardId = boardToUse;
                        logger.log(`Getting client for board: ${boardToUse}`);
                        modbusClient = await client_registry_1.default.getModbusClientV2(boardToUse, node);
                    }
                    else {
                        modbusClient = await client_registry_1.default.getModbusClientV2(configData.config, node);
                    }
                    // Wait a moment for Modbus connection to establish
                    await new Promise(resolve => setTimeout(resolve, 1000)); // Wait 1 second for connection
                    if (!modbusClient.isConnectedCheck()) {
                        // The shared transport reconnects independently. Keep building RPC ingress
                        // so a board that starts later does not leave control permanently uninitialized.
                        logger.warn("Modbus is not connected yet; RPC will initialize while the transport reconnects");
                        diagnostic.emit("warn", "node.modbus_waiting", { nodeInstanceId, boardId: acquiredBoardId });
                    }
                    logger.log("Modbus client acquired; connection is monitored independently");
                }
                catch (error) {
                    initPhase = "failed";
                    const errorMsg = `Modbus initialization failed: ${error.message}`;
                    logger.error(errorMsg);
                    diagnostic.emit("error", "node.init_failed", { nodeInstanceId, phase: "modbus_initialization", error: { message: error.message } });
                    if (modbusClient) {
                        if (isMultiBoardMode && acquiredBoardId)
                            client_registry_1.default.releaseClientV2("modbus-board", node, acquiredBoardId);
                        else
                            client_registry_1.default.releaseClientV2("modbus", node);
                    }
                    node.status({ fill: "red", shape: "ring", text: "Modbus connection failed" });
                    return;
                }
                if (initPhase === "closed") {
                    if (isMultiBoardMode && acquiredBoardId)
                        client_registry_1.default.releaseClientV2("modbus-board", node, acquiredBoardId);
                    else
                        client_registry_1.default.releaseClientV2("modbus", node);
                    return;
                }
                try {
                    // Initialize MQTT client
                    // Add delay to avoid race conditions with other nodes
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    mqttClient = config.mqttBroker === "thingsboard"
                        ? await client_registry_1.default.getThingsboardMqttClient(mqttConfig, node)
                        : await client_registry_1.default.getLocalMqttClient(mqttConfig, node);
                }
                catch (error) {
                    initPhase = "failed";
                    const errorMsg = `MQTT initialization failed: ${error.message}`;
                    logger.error(errorMsg);
                    diagnostic.emit("error", "node.init_failed", { nodeInstanceId, phase: "mqtt_initialization", error: { message: error.message } });
                    if (modbusClient) {
                        if (isMultiBoardMode && acquiredBoardId)
                            client_registry_1.default.releaseClientV2("modbus-board", node, acquiredBoardId);
                        else
                            client_registry_1.default.releaseClientV2("modbus", node);
                    }
                    node.status({ fill: "red", shape: "ring", text: "MQTT connection failed" });
                    return;
                }
                if (initPhase === "closed") {
                    if (mqttClient) {
                        if (config.mqttBroker === "thingsboard")
                            client_registry_1.default.releaseClient("thingsboard", node);
                        else
                            client_registry_1.default.releaseClient("local", node);
                    }
                    if (isMultiBoardMode && acquiredBoardId)
                        client_registry_1.default.releaseClientV2("modbus-board", node, acquiredBoardId);
                    else
                        client_registry_1.default.releaseClientV2("modbus", node);
                    return;
                }
                if (!modbusClient || !mqttClient) {
                    node.error(constants_1.ERROR_MESSAGES.CLIENT_INIT_FAILED);
                    node.status({ fill: "red", shape: "ring", text: constants_1.ERROR_MESSAGES.CLIENT_INIT_FAILED });
                    return;
                }
                // Initialize services
                const modbusService = new modbusService_1.ModbusService(serviceOptions, modbusClient, scalingUtils);
                mqttService = new mqttService_1.MqttService(serviceOptions, mqttClient, publishTopic);
                messageHandler = new messageHandler_1.MessageHandler(serviceOptions, { nodeInstanceId, brokerRole: config.mqttBroker, deviceId: deviceIdForDiag });
                const luoiHandler = new luoi_mapping_handler_1.LuoiMappingHandler(node, modbusService, validationService, mqttService);
                rpcHandler = new rpcHandler_1.RpcHandler(serviceOptions, configService, validationService, modbusService, mqttService, luoiHandler);
                rpcHandler.setWaterHammerDelayMs((0, fertigation_start_sequence_1.resolveWaterHammerDelayMs)(config.waterHammerDelay));
                // Connect to ProtectionGateService if available
                const globalContext = node.context().global;
                const protectionGate = globalContext.get('protectionGateService');
                if (protectionGate) {
                    rpcHandler.setProtectionGate(protectionGate);
                    logger.log("ProtectionGateService connected to RpcHandler");
                }
                else {
                    logger.log("ProtectionGateService not found in global context — protection disabled for RPC");
                }
                const detachMqttMessageHandler = (0, rpc_mqtt_ingress_1.attachRpcMqttMessageHandler)(mqttClient, async ({ message }) => {
                    lastReceivedAt = new Date().toISOString();
                    await messageHandler.processMqttMessage(message, subscribeTopic, async (payload, traceContext) => {
                        lastRpcStartedAt = new Date().toISOString();
                        await rpcHandler.handleRpcRequest(payload, 3, traceContext);
                        lastExecutionFinishedAt = new Date().toISOString();
                    }, { nodeInstanceId, brokerRole: config.mqttBroker, deviceId: deviceIdForDiag });
                }, error => {
                    logger.error(`Error processing MQTT message: ${error.message}`);
                    diagnostic.emit("error", "rpc.ingress_failed", { nodeInstanceId, error: { message: error.message } });
                });
                handlerAttached = true;
                diagnostic.emit("info", "mqtt.handler_attached", { nodeInstanceId, topic: subscribeTopic });
                // Install all listeners before the first subscription attempt.
                const setupSubscription = async (isRetry = false) => {
                    var _a, _b;
                    if (subscriptionAttemptInProgress || initPhase === "closed")
                        return false;
                    subscriptionAttemptInProgress = true;
                    subscriptionState = "pending";
                    diagnostic.emit("info", "mqtt.subscribe_started", { nodeInstanceId, brokerRole: config.mqttBroker, topic: subscribeTopic, retry: isRetry });
                    try {
                        if (!mqttClient)
                            throw new Error("MQTT client is null after initialization");
                        if (!mqttClient.isConnected()) {
                            try {
                                await mqttClient.waitForConnection(10000);
                            }
                            catch (error) {
                                (_a = mqttClient.resetCircuitBreaker) === null || _a === void 0 ? void 0 : _a.call(mqttClient);
                                throw error;
                            }
                        }
                        if (initPhase === "closed")
                            return false;
                        for (let attempt = 1; attempt <= 5; attempt++) {
                            try {
                                await mqttClient.subscribe(subscribeTopic);
                                if (initPhase === "closed")
                                    return false;
                                subscriptionState = "subscribed";
                                initPhase = "ready";
                                diagnostic.emit("info", "mqtt.subscribe_succeeded", { nodeInstanceId, topic: subscribeTopic, retry: isRetry });
                                diagnostic.emit("info", "node.ready", { nodeInstanceId, handlerAttached, inputHandlerAttached, subscriptionState });
                                node.status({ fill: "green", shape: "dot", text: "Ready - Listening for MQTT messages" });
                                if (subscriptionRetryInterval)
                                    clearInterval(subscriptionRetryInterval);
                                subscriptionRetryInterval = null;
                                node.context().set("subscriptionRetryInterval", null);
                                if (subscriptionRecoveryTimeout)
                                    clearTimeout(subscriptionRecoveryTimeout);
                                subscriptionRecoveryTimeout = null;
                                if (recoveryStatusListener)
                                    (_b = mqttClient.removeListener) === null || _b === void 0 ? void 0 : _b.call(mqttClient, "mqtt-status", recoveryStatusListener);
                                recoveryStatusListener = undefined;
                                return true;
                            }
                            catch (error) {
                                logger.error(`Failed to subscribe (${attempt}/5): ${error.message}`);
                                if (attempt < 5)
                                    await new Promise(resolve => setTimeout(resolve, 2000));
                            }
                        }
                        throw new Error(`Failed to subscribe to ${subscribeTopic} after 5 attempts`);
                    }
                    catch (error) {
                        if (initPhase === "closed")
                            return false;
                        subscriptionState = "failed";
                        initPhase = "subscription_wait";
                        diagnostic.emit("error", "mqtt.subscribe_failed", {
                            nodeInstanceId,
                            topic: subscribeTopic,
                            retry: isRetry,
                            error: { message: error.message },
                        });
                        if (initPhase !== "closed" && !subscriptionRetryInterval) {
                            subscriptionRetryInterval = setInterval(() => { void setupSubscription(true); }, 30000);
                            node.context().set("subscriptionRetryInterval", subscriptionRetryInterval);
                        }
                        return false;
                    }
                    finally {
                        subscriptionAttemptInProgress = false;
                    }
                };
                // Auto-detect config changes every 30 seconds
                configCheckInterval = setInterval(async () => {
                    try {
                        const newConfig = readModbusConfig();
                        // Check if mode has changed or if critical config has changed
                        let hasChanged = false;
                        let changeDescription = "";
                        if (currentModbusConfig.mode !== newConfig.mode) {
                            hasChanged = true;
                            changeDescription = `mode changed from ${currentModbusConfig.mode} to ${newConfig.mode}`;
                        }
                        else if (newConfig.mode === 'single' && currentModbusConfig.mode === 'single') {
                            // Check single mode config changes
                            const oldCfg = currentModbusConfig.config;
                            const newCfg = newConfig.config;
                            hasChanged =
                                oldCfg.host !== newCfg.host ||
                                    oldCfg.tcpPort !== newCfg.tcpPort ||
                                    oldCfg.serialPort !== newCfg.serialPort ||
                                    oldCfg.type !== newCfg.type;
                            if (hasChanged) {
                                changeDescription = `${newCfg.host}:${newCfg.tcpPort}`;
                            }
                        }
                        else if (newConfig.mode === 'multi' && currentModbusConfig.mode === 'multi') {
                            // Check multi mode config changes
                            const oldBoards = JSON.stringify(currentModbusConfig.boards);
                            const newBoards = JSON.stringify(newConfig.boards);
                            hasChanged = oldBoards !== newBoards;
                            if (hasChanged) {
                                changeDescription = `board configuration updated`;
                            }
                        }
                        if (hasChanged) {
                            logger.log(`Config change detected: ${changeDescription}`);
                            // Reinitialize based on new mode
                            if (newConfig.mode === 'multi') {
                                const multiConfig = {
                                    mode: 'multi',
                                    defaultBoard: newConfig.defaultBoard,
                                    boards: newConfig.boards
                                };
                                client_registry_1.default.initializeMultiBoardConfig(multiConfig, node);
                                // Get new client for current board
                                const boardToUse = currentBoardId || newConfig.defaultBoard;
                                modbusClient = await client_registry_1.default.getModbusClientV2(boardToUse, node);
                            }
                            else {
                                // Single mode reload
                                const reloaded = await client_registry_1.default.reloadModbusConfig(newConfig.config, node);
                                if (reloaded) {
                                    modbusClient = await client_registry_1.default.getModbusClientV2(newConfig.config, node);
                                }
                            }
                            // Update service with new client
                            if (modbusService && modbusClient) {
                                modbusService.modbusClient = modbusClient;
                            }
                            currentModbusConfig = Object.assign({}, newConfig);
                            isMultiBoardMode = newConfig.mode === 'multi';
                            node.status({ fill: "green", shape: "dot", text: `Reloaded: ${changeDescription}` });
                            setTimeout(() => {
                                node.status({ fill: "green", shape: "dot", text: "Ready - Listening for MQTT messages" });
                            }, 5000);
                        }
                    }
                    catch (error) {
                        logger.error(`[HOT-RELOAD] Config check error: ${error.message}`);
                    }
                }, 30000); // Check every 30 seconds
                // Node initialization completed successfully
                logger.log(`Initialized: ${config.mqttBroker} | topic=${subscribeTopic}`);
                // Handle input messages for dynamic configuration updates and RPC commands
                node.on('input', async (msg) => {
                    var _a, _b;
                    lastReceivedAt = new Date().toISOString();
                    logger.log('Input message received');
                    node.status({ fill: "blue", shape: "dot", text: constants_1.STATUS_MESSAGES.MESSAGE_RECEIVED });
                    // Handle manual Modbus config reload command
                    if (msg.topic === 'reload-modbus-config' || msg.payload === 'reload-modbus-config') {
                        logger.log("Manual Modbus config reload requested");
                        try {
                            const newConfig = readModbusConfig();
                            // Reinitialize based on mode
                            if (newConfig.mode === 'multi') {
                                const multiConfig = {
                                    mode: 'multi',
                                    defaultBoard: newConfig.defaultBoard,
                                    boards: newConfig.boards
                                };
                                client_registry_1.default.initializeMultiBoardConfig(multiConfig, node);
                                const boardToUse = currentBoardId || newConfig.defaultBoard;
                                modbusClient = await client_registry_1.default.getModbusClientV2(boardToUse, node);
                            }
                            else {
                                const reloaded = await client_registry_1.default.reloadModbusConfig(newConfig.config, node);
                                if (reloaded) {
                                    modbusClient = await client_registry_1.default.getModbusClientV2(newConfig.config, node);
                                }
                            }
                            if (modbusService && modbusClient) {
                                modbusService.modbusClient = modbusClient;
                            }
                            currentModbusConfig = Object.assign({}, newConfig);
                            logger.log("Manual reload completed");
                        }
                        catch (error) {
                            logger.error(`Manual reload failed: ${error.message}`);
                        }
                        return;
                    }
                    // Handle RPC commands from input
                    if ((msg.payload && typeof msg.payload === 'object' && (msg.payload.method === 'set_state' || msg.payload.method === 'set_state_batch')) ||
                        (typeof msg.method === 'string' && (msg.method === 'set_state' || msg.method === 'set_state_batch'))) {
                        const inputTrace = (0, trace_context_1.createTraceContext)({
                            runtimeBootId: runtime_1.runtimeBootId,
                            nodeId: node.id,
                            nodeInstanceId,
                            ingress: "node_input",
                            brokerRole: "none",
                            deviceId: deviceIdForDiag,
                            payload: (_a = msg.payload) !== null && _a !== void 0 ? _a : { method: msg.method, params: msg.params },
                            nodeRedMessageId: msg._msgid,
                        });
                        diagnostic.emit("info", "rpc.received", Object.assign(Object.assign({}, inputTrace), { method: ((_b = msg.payload) === null || _b === void 0 ? void 0 : _b.method) || msg.method }));
                        let rpcBody;
                        try {
                            if (typeof msg.payload === 'object' && (msg.payload.method === 'set_state' || msg.payload.method === 'set_state_batch')) {
                                rpcBody = msg.payload;
                            }
                            else if (typeof msg.method === 'string' && (msg.method === 'set_state' || msg.method === 'set_state_batch') && msg.params) {
                                rpcBody = {
                                    method: msg.method,
                                    params: msg.params,
                                    timeout: msg.timeout
                                };
                            }
                            else {
                                throw new Error(constants_1.ERROR_MESSAGES.INVALID_RPC_FORMAT);
                            }
                        }
                        catch (error) {
                            logger.error(constants_1.ERROR_MESSAGES.RPC_INPUT_FAILED + `: ${error.message}`);
                            diagnostic.emit("error", "rpc.parse_failed", Object.assign(Object.assign({}, inputTrace), { disposition: "rejected", error: { message: error.message } }));
                            node.status({ fill: "red", shape: "ring", text: constants_1.STATUS_MESSAGES.RPC_INPUT_ERROR });
                            return;
                        }
                        const attached = (0, trace_context_1.attachBusinessRequestId)(inputTrace, rpcBody);
                        const traceContext = attached.context;
                        if (attached.invalidSource)
                            diagnostic.emit("warn", "rpc.request_id_invalid", Object.assign(Object.assign({}, traceContext), { source: attached.invalidSource }));
                        diagnostic.emit("info", "rpc.accepted", Object.assign(Object.assign({}, traceContext), { method: rpcBody.method, disposition: "accepted" }));
                        node.status({ fill: "blue", shape: "dot", text: constants_1.STATUS_MESSAGES.PROCESSING_RPC_INPUT });
                        lastRpcStartedAt = new Date().toISOString();
                        try {
                            await rpcHandler.handleRpcRequest(rpcBody, 3, traceContext);
                            lastExecutionFinishedAt = new Date().toISOString();
                        }
                        catch (error) {
                            logger.error(constants_1.ERROR_MESSAGES.RPC_INPUT_FAILED + `: ${error.message}`);
                            diagnostic.emit("error", "rpc.ingress_failed", Object.assign(Object.assign({}, traceContext), { error: { message: error.message } }));
                            node.status({ fill: "red", shape: "ring", text: constants_1.STATUS_MESSAGES.RPC_INPUT_ERROR });
                        }
                    }
                });
                inputHandlerAttached = true;
                // Cleanup when node is removed
                node.on('close', async (done) => {
                    var _a;
                    try {
                        // Stop config check interval
                        if (configCheckInterval) {
                            clearInterval(configCheckInterval);
                            configCheckInterval = null;
                            logger.log("[CLEANUP] Config check interval stopped");
                        }
                        // Stop subscription retry interval if exists
                        const storedRetryInterval = node.context().get('subscriptionRetryInterval');
                        if (subscriptionRetryInterval || storedRetryInterval) {
                            clearInterval(subscriptionRetryInterval || storedRetryInterval);
                            subscriptionRetryInterval = null;
                            node.context().set("subscriptionRetryInterval", null);
                            logger.log("[CLEANUP] Subscription retry interval stopped");
                        }
                        if (subscriptionRecoveryTimeout) {
                            clearTimeout(subscriptionRecoveryTimeout);
                            subscriptionRecoveryTimeout = null;
                        }
                        if (recoveryStatusListener) {
                            (_a = mqttClient.removeListener) === null || _a === void 0 ? void 0 : _a.call(mqttClient, "mqtt-status", recoveryStatusListener);
                            recoveryStatusListener = undefined;
                        }
                        // Clear all timeouts and caches
                        mqttService.clearAllTimeouts();
                        messageHandler.clearProcessedMessages();
                        configService.clearNodeConfigs();
                        detachMqttMessageHandler();
                        // Disconnect clients
                        mqttClient.disconnect();
                        // Release Modbus client (multi-board aware)
                        if (isMultiBoardMode && acquiredBoardId) {
                            client_registry_1.default.releaseClientV2("modbus-board", node, acquiredBoardId);
                        }
                        else {
                            client_registry_1.default.releaseClientV2("modbus", node);
                        }
                        if (config.mqttBroker === "thingsboard") {
                            client_registry_1.default.releaseClient("thingsboard", node);
                        }
                        else {
                            client_registry_1.default.releaseClient("local", node);
                        }
                        logger.log("Node closed and all resources cleaned");
                        initPhase = "closed";
                        done();
                    }
                    catch (error) {
                        logger.error(`Cleanup error: ${error.message}`);
                        done();
                    }
                });
                // Attach ingress and cleanup listeners before waiting for MQTT subscription.
                const subscribed = await setupSubscription();
                if (!subscribed && initPhase !== "closed") {
                    node.status({ fill: "red", shape: "ring", text: constants_1.ERROR_MESSAGES.SUBSCRIPTION_FAILED });
                    subscriptionRecoveryTimeout = setTimeout(() => {
                        if (initPhase === "closed")
                            return;
                        if (mqttClient.isConnected()) {
                            void setupSubscription(true);
                            return;
                        }
                        recoveryStatusListener = ({ status }) => {
                            if (initPhase === "closed")
                                return;
                            if (status === "connected") {
                                void setupSubscription(true);
                            }
                            else if (status === "disconnected") {
                                node.status({ fill: "yellow", shape: "ring", text: "Disconnected - recovering" });
                                setTimeout(() => { var _a; return (_a = mqttClient.resetCircuitBreaker) === null || _a === void 0 ? void 0 : _a.call(mqttClient); }, 1000);
                            }
                        };
                        mqttClient.once("mqtt-status", recoveryStatusListener);
                    }, 3000);
                }
            }
            catch (error) {
                logger.error(`Node initialization failed: ${error.message}`);
                if (initPhase !== "closed")
                    initPhase = "failed";
                diagnostic.emit("error", "node.init_failed", { nodeInstanceId, phase: initPhase, error: { message: error.message } });
                node.status({ fill: "red", shape: "ring", text: "Initialization failed" });
            }
        })().catch((error) => {
            logger.error(`Async initialization failed: ${error.message}`);
            node.status({ fill: "red", shape: "ring", text: "Async init failed" });
        });
    }
    RED.nodes.registerType("viis-rpc-control", ViisRpcControlNode);
};
