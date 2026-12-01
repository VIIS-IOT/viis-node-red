import { ConfigAlertService } from "../services/configAlertService";
import type { ConfigSection } from "../services/configService";
/**
 * Auto Control Handler for VIIS Auto Microclimate Control Node
 * Main orchestrator for all control logic
 */

import {
    IAutoControlHandler,
    ServiceOptions,
    ILogger,
    IConfigService,
    ISensorService,
    IModbusService,
    IFanControlService,
    IWaterPumpControlService,
    ICurtainControlService,
    ControlAction,
    ControlExecutionResult
} from "../interfaces/types";
import {
    CONTEXT_KEYS,
    CONTROL_CONFIG,
    CURTAIN_CONFIG,
    STATUS_MESSAGES,
    ERROR_MESSAGES
} from "../constants";
import { GLOBAL_CONTEXT_KEYS } from "../../viis-telemetry/viis-telemetry-constants";
import { Logger } from "../utils/logger";
import { hasTimeElapsed, getCurrentTimestamp } from "../utils/timeUtils";

export class AutoControlHandler implements IAutoControlHandler {
    private node: any;
    private flowContext: any;
    private logger: ILogger;
    private configService: IConfigService;
    private sensorService: ISensorService;
    private modbusService: IModbusService;
    private fanControlService: IFanControlService;
    private waterPumpControlService: IWaterPumpControlService;
    private curtainControlService: ICurtainControlService;

    private controlTimer: NodeJS.Timeout | null = null;
    private controlActiveState: boolean = false;
    private pollingInterval: number;
    private configAlert?: ConfigAlertService;

    constructor(
        options: ServiceOptions,
        configService: IConfigService,
        sensorService: ISensorService,
        modbusService: IModbusService,
        fanControlService: IFanControlService,
        waterPumpControlService: IWaterPumpControlService,
        curtainControlService: ICurtainControlService,
        pollingInterval: number = CONTROL_CONFIG.POLLING_INTERVAL_MS,
        configAlert?: ConfigAlertService
    ) {
        this.configAlert = configAlert;
        this.node = options.node;
        this.flowContext = options.flowContext;
        this.logger = new Logger(options.node, options.nodeId);
        this.configService = configService;
        this.sensorService = sensorService;
        this.modbusService = modbusService;
        this.fanControlService = fanControlService;
        this.waterPumpControlService = waterPumpControlService;
        this.curtainControlService = curtainControlService;
        this.pollingInterval = pollingInterval;
    }

    /**
     * Execute a single control cycle
     */
    async executeControlCycle(): Promise<void> {
        try {
            this.logger.debug("Starting control cycle");
            this.node.status({ fill: "blue", shape: "dot", text: STATUS_MESSAGES.PROCESSING });

            // Check if enough time has passed since last execution
            const lastExecution = this.flowContext.get(CONTEXT_KEYS.LAST_CONTROL_EXECUTION) || 0;
            if (!hasTimeElapsed(lastExecution, this.pollingInterval)) {
                this.logger.debug("Skipping control cycle - too soon since last execution");
                return;
            }

            // Update last execution time
            this.flowContext.set(CONTEXT_KEYS.LAST_CONTROL_EXECUTION, getCurrentTimestamp());

            // Get configuration
            const config = this.configService.getConfig();
            this.logger.warn(`Configuration: ${JSON.stringify(config)}`);

            // Get sensor data and device status
            const sensorData = this.sensorService.getSensorData();
            const deviceStatus = this.sensorService.getDeviceStatus();
            this.logger.warn(`Sensor data: ${JSON.stringify(sensorData)}`);
            this.logger.warn(`Device status: ${JSON.stringify(deviceStatus)}`);

            if (!sensorData || !deviceStatus) {
                this.logger.warn("Missing sensor data or device status, skipping control cycle");
                this.node.status({ fill: "yellow", shape: "ring", text: "No sensor data" });
                return;
            }

            // if (!this.sensorService.isDataValid()) {
            //     this.logger.warn("Sensor data is invalid or too old, skipping control cycle");
            //     this.node.status({ fill: "yellow", shape: "ring", text: "Stale data" });
            //     return;
            // }

            // Check if Modbus is ready
            if (!this.modbusService.isReady()) {
                this.logger.warn("Modbus service not ready, skipping control cycle");
                this.node.status({ fill: "red", shape: "ring", text: "Modbus not ready" });
                return;
            }

            // Collect all control actions
            const allActions: ControlAction[] = [];
            const skippedSections: string[] = [];

            // 1. Process water pump control first (K4 priority check)
            if (this.configService.isWaterPumpConfigValid()) {
                const k4OverrideActions = this.waterPumpControlService.checkK4PriorityOverride(config, sensorData);
                if (k4OverrideActions.length > 0) {
                    // K4 override takes priority
                    allActions.push(...k4OverrideActions);
                    this.logger.log("K4 priority override activated for water pump");
                } else {
                    // Normal water pump control
                    const waterPumpActions = await this.waterPumpControlService.processWaterPumpControl(config, sensorData, deviceStatus);
                    allActions.push(...waterPumpActions);
                }
            } else {
                skippedSections.push("waterPump");
                this.logger.warn("Skipping water pump control — invalid config");
            }

            // 2. Process fan control
            if (this.configService.isFanConfigValid()) {
                const fanActions = await this.fanControlService.processFanControl(config, sensorData, deviceStatus);
                allActions.push(...fanActions);
            } else {
                skippedSections.push("fan");
                this.logger.warn("Skipping fan control — invalid config");
            }

            // 2b. Circulation fans (own section: a mistake here no longer stops the big fans, and back)
            if (this.configService.isFanDaoConfigValid()) {
                const fanDaoActions = this.fanControlService.processCirculationFanControl
                    ? await this.fanControlService.processCirculationFanControl(config)
                    : [];
                allActions.push(...fanDaoActions);
            } else {
                skippedSections.push("fanDao");
                this.logger.warn("Skipping circulation fan control — invalid config");
            }

            // 3. Process curtain control
            if (this.configService.isCurtainConfigValid()) {
                const curtainActions = await this.curtainControlService.processCurtainControl(config, sensorData, deviceStatus);
                allActions.push(...curtainActions);
            } else {
                skippedSections.push("curtain");
                this.logger.warn("Skipping curtain control — invalid config");
            }

            // Execute all actions
            if (allActions.length > 0) {
                this.logger.log(`Executing ${allActions.length} control actions`);
                const result = await this.modbusService.executeControlActions(allActions);

                const skipNote = skippedSections.length > 0 ? ` (skip: ${skippedSections.join(',')})` : '';
                if (result.success) {
                    this.node.status({ fill: "green", shape: "dot", text: `${result.actionsExecuted.length} actions${skipNote}` });
                    this.logger.log(`Control cycle completed successfully: ${result.actionsExecuted.length} actions executed${skipNote}`);
                } else {
                    this.node.status({ fill: "red", shape: "ring", text: `${result.errors.length} errors${skipNote}` });
                    this.logger.error(`Control cycle completed with errors: ${result.errors.join(', ')}${skipNote}`);
                }

                // Send output message with results
                this.sendOutputMessage(result, config, sensorData);
            } else {
                const skipNote = skippedSections.length > 0 ? ` (skip: ${skippedSections.join(',')})` : '';
                this.node.status({ fill: "green", shape: "ring", text: `${STATUS_MESSAGES.READY}${skipNote}` });
                this.logger.debug(`Control cycle completed - no actions needed${skipNote}`);
            }

            // Tell the customer when a section is stopped by a wrong setting (and when it is fixed)
            if (this.configAlert && this.configService.getSectionIssues) {
                for (const section of ["fan", "fanDao", "waterPump", "curtain"] as ConfigSection[]) {
                    // not awaited: a slow or unreachable server must never delay the control cycle
                    this.configAlert.update(section, this.configService.getSectionIssues(section))
                        .catch((e) => this.logger.error(`Config alert ${section}: ${(e as Error).message}`));
                }
            }

        } catch (error) {
            this.logger.error(`${ERROR_MESSAGES.CONTROL_LOGIC_ERROR}: ${(error as Error).message}`);
            this.node.status({ fill: "red", shape: "ring", text: STATUS_MESSAGES.ERROR });
        }
    }

    /**
     * Start the control loop
     */
    startControlLoop(): void {
        if (this.controlActiveState) {
            this.logger.warn("Control loop is already active");
            return;
        }

        this.logger.log(`Starting control loop with ${this.pollingInterval}ms interval`);
        this.controlActiveState = true;

        // Execute first cycle immediately
        this.executeControlCycle();

        // Set up recurring timer
        this.controlTimer = setInterval(() => {
            this.executeControlCycle();
        }, this.pollingInterval);

        this.node.status({ fill: "green", shape: "dot", text: STATUS_MESSAGES.READY });
    }

    /**
     * Stop the control loop
     */
    stopControlLoop(): void {
        if (!this.controlActiveState) {
            this.logger.warn("Control loop is not active");
            return;
        }

        this.logger.log("Stopping control loop");
        this.controlActiveState = false;

        if (this.controlTimer) {
            clearInterval(this.controlTimer);
            this.controlTimer = null;
        }

        this.node.status({ fill: "grey", shape: "ring", text: STATUS_MESSAGES.DISABLED });
    }

    /**
     * Check if control is active
     */
    isControlActive(): boolean {
        return this.controlActiveState;
    }

    /**
     * Update polling interval
     */
    updatePollingInterval(intervalMs: number): void {
        if (intervalMs < 1000) {
            this.logger.warn("Polling interval too short, minimum is 1000ms");
            return;
        }

        this.pollingInterval = intervalMs;
        this.logger.log(`Updated polling interval to ${intervalMs}ms`);

        // Restart control loop if active
        if (this.controlActiveState) {
            this.stopControlLoop();
            this.startControlLoop();
        }
    }

    /**
     * Send output message with control results
     */
    private sendOutputMessage(
        result: ControlExecutionResult,
        config: any,
        sensorData: any
    ): void {
        try {
            // Get detailed fan control debug information
            const fanDebugInfo = this.getFanControlDebugInfo(config, sensorData);

            // Get detailed curtain control debug information
            const curtainDebugInfo = this.getCurtainDebugInfo(config, sensorData);

            const outputMessage = {
                payload: {
                    timestamp: result.timestamp,
                    success: result.success,
                    actionsExecuted: result.actionsExecuted.length,
                    errors: result.errors.length,
                    sensorData: {
                        temp_indoor: sensorData.temp_indoor,
                        humi_indoor: sensorData.humi_indoor,
                        light_indoor: sensorData.light_indoor,
                        temp_outdoor: sensorData.temp_outdoor,
                        humi_outdoor: sensorData.humi_outdoor,
                        light_outdoor: sensorData.light_outdoor
                    },
                    controlStatus: {
                        fanControlEnabled: config.set_mode_fan === 1,
                        waterPumpEnabled: config.set_mode_tuong_nuoc === 1,
                        curtainControlEnabled: config.set_mode_luoi === 1
                    },
                    fanControl: fanDebugInfo,
                    curtainControl: curtainDebugInfo,
                    actions: result.actionsExecuted.map(action => ({
                        device: action.deviceKey,
                        value: action.value,
                        reason: action.reason
                    }))
                }
            };

            this.node.send(outputMessage);

        } catch (error) {
            this.logger.error(`Failed to send output message: ${(error as Error).message}`);
        }
    }

    /**
     * Get detailed fan control debugging information
     */
    private getFanControlDebugInfo(config: any, sensorData: any): any {
        try {
            if (config.set_mode_fan !== 1) {
                return {
                    enabled: false,
                    reason: "Fan control disabled"
                };
            }

            const temperature = sensorData.temp_indoor;
            const humidity = sensorData.humi_indoor;

            if (temperature === undefined || humidity === undefined) {
                return {
                    enabled: true,
                    error: "Missing temperature or humidity data"
                };
            }

            // Get temperature thresholds
            const thresholds = {
                k1: config.set_k1_fan || 25,
                k2: config.set_k2_fan || 30,
                k3: config.set_k3_fan || 35,
                k4: config.set_k4_fan || 40
            };

            // Determine current threshold level
            let currentThreshold = "BELOW_K1";
            let requiredFanCount = 0;

            if (temperature >= thresholds.k4) {
                currentThreshold = "K4";
                requiredFanCount = 6;
            } else if (temperature >= thresholds.k3) {
                currentThreshold = "K3";
                requiredFanCount = 4;
            } else if (temperature >= thresholds.k2) {
                currentThreshold = "K2";
                requiredFanCount = 3;
            } else if (temperature >= thresholds.k1) {
                currentThreshold = "K1";
                requiredFanCount = 2;
            }

            // Get current device status
            const deviceStatus = this.node.context().global.get(GLOBAL_CONTEXT_KEYS.COIL_REGISTER_DATA) || {};
            const currentActiveFans = Object.keys(deviceStatus).filter(key =>
                deviceStatus[key] === true && ['quat_1', 'quat_2', 'quat_3', 'quat_4', 'quat_5', 'quat_6'].includes(key)
            );

            // Get rotation state information
            const rotationInfo = this.getRotationStateInfo(config, requiredFanCount);

            // Get transition state information
            const transitionInfo = this.getTransitionStateInfo();

            // Get fan group information
            const fanGroupInfo = this.getFanGroupInfo(requiredFanCount, currentActiveFans);

            return {
                enabled: true,
                mode: config.set_auto_mode_fan === 1 ? "ROTATION" : "THRESHOLD",
                temperature: temperature,
                humidity: humidity,
                thresholds: thresholds,
                currentThreshold: currentThreshold,
                requiredFanCount: requiredFanCount,
                currentActiveFans: currentActiveFans,
                currentActiveFanCount: currentActiveFans.length,
                rotationInterval: config.set_time_alternate_fan || 15,
                fanGroups: fanGroupInfo,
                rotation: rotationInfo,
                transition: transitionInfo
            };

        } catch (error) {
            return {
                enabled: true,
                error: `Debug info error: ${(error as Error).message}`
            };
        }
    }

    /**
     * Get rotation state information for debugging
     */
    private getRotationStateInfo(config: any, requiredFanCount: number): any {
        try {
            if (config.set_auto_mode_fan === 1) {
                // Rotation mode
                const rotationState = this.flowContext.get('fanRotationState');
                return {
                    type: "ROTATION_MODE",
                    state: rotationState,
                    groupSize: config.set_gr_alternate_fan || 2
                };
            } else {
                // Threshold mode rotation
                const contextKey = `fanRotationState_threshold_${requiredFanCount}`;
                const thresholdRotationState = this.flowContext.get(contextKey);
                return {
                    type: "THRESHOLD_MODE",
                    state: thresholdRotationState,
                    contextKey: contextKey,
                    requiredFanCount: requiredFanCount
                };
            }
        } catch (error) {
            return {
                error: `Rotation info error: ${(error as Error).message}`
            };
        }
    }

    /**
     * Get transition state information for debugging
     */
    private getTransitionStateInfo(): any {
        try {
            const transitionState = this.flowContext.get('fanGroupTransitionState');
            const lastCompletionTime = this.flowContext.get('fanGroupTransitionState_last_completion');

            return {
                isTransitioning: transitionState?.isTransitioning || false,
                phase: transitionState?.phase || null,
                previousGroup: transitionState?.previousGroup || [],
                nextGroup: transitionState?.nextGroup || [],
                reason: transitionState?.reason || null,
                lastCompletionTime: lastCompletionTime || 0,
                timeSinceLastCompletion: lastCompletionTime ? Date.now() - lastCompletionTime : null
            };
        } catch (error) {
            return {
                error: `Transition info error: ${(error as Error).message}`
            };
        }
    }

    /**
     * Get fan group information for debugging
     */
    private getFanGroupInfo(requiredFanCount: number, currentActiveFans: string[]): any {
        try {
            // Define fan group configurations
            const fanGroupConfigs: Record<number, string[][]> = {
                1: [
                    ["quat_1"], ["quat_2"], ["quat_3"], ["quat_4"], ["quat_5"], ["quat_6"]
                ],
                2: [
                    ["quat_1", "quat_4"], ["quat_2", "quat_5"], ["quat_3", "quat_6"]
                ],
                3: [
                    ["quat_1", "quat_3", "quat_5"], ["quat_2", "quat_4", "quat_6"]
                ],
                4: [
                    ["quat_1", "quat_2", "quat_4", "quat_5"],
                    ["quat_2", "quat_3", "quat_5", "quat_6"],
                    ["quat_1", "quat_3", "quat_4", "quat_6"]
                ],
                6: [
                    ["quat_1", "quat_2", "quat_3", "quat_4", "quat_5", "quat_6"]
                ]
            };

            const availableGroups: string[][] = fanGroupConfigs[requiredFanCount] || [];

            // Find which group the current active fans match
            let currentGroupIndex = -1;
            let currentGroupName = "UNKNOWN";

            if (currentActiveFans.length > 0) {
                const sortedCurrentFans = [...currentActiveFans].sort();
                currentGroupIndex = availableGroups.findIndex(group => {
                    const sortedGroup = [...group].sort();
                    return sortedCurrentFans.length === sortedGroup.length &&
                        sortedCurrentFans.every((fan, index) => fan === sortedGroup[index]);
                });

                if (currentGroupIndex >= 0) {
                    currentGroupName = `GROUP_${currentGroupIndex + 1}`;
                } else {
                    currentGroupName = "CUSTOM";
                }
            } else {
                currentGroupName = "NONE";
            }

            return {
                requiredFanCount: requiredFanCount,
                availableGroups: availableGroups,
                totalAvailableGroups: availableGroups.length,
                currentGroupIndex: currentGroupIndex,
                currentGroupName: currentGroupName,
                currentActiveFans: currentActiveFans,
                isValidGroup: currentGroupIndex >= 0,
                groupDetails: availableGroups.map((group, index) => ({
                    groupIndex: index,
                    groupName: `GROUP_${index + 1}`,
                    fans: group,
                    isActive: currentGroupIndex === index
                }))
            };
        } catch (error) {
            return {
                error: `Fan group info error: ${(error as Error).message}`
            };
        }
    }

    /**
     * Get detailed curtain control debugging information
     */
    private getCurtainDebugInfo(config: any, sensorData: any): any {
        try {
            if (config.set_mode_luoi !== 1) {
                return {
                    enabled: false,
                    reason: "Curtain control disabled"
                };
            }

            const lightOutdoor = sensorData.light_outdoor;
            const lightIndoor = sensorData.light_indoor;

            if (lightOutdoor === undefined || lightIndoor === undefined) {
                return {
                    enabled: true,
                    error: "Missing light sensor data",
                    light_outdoor: lightOutdoor,
                    light_indoor: lightIndoor
                };
            }

            // Get current device status
            const deviceStatus = this.node.context().global.get(GLOBAL_CONTEXT_KEYS.COIL_REGISTER_DATA) || {};

            // Get tolerance timers from flow context
            const toleranceTimers = this.flowContext.get(CONTEXT_KEYS.CURTAIN_TOLERANCE_TIMERS) || [];

            // Build luoi details
            const luoiKeys = ["luoi_1", "luoi_2", "luoi_3", "luoi_4"];
            const luoiDetails: Record<string, any> = {};

            for (const luoiKey of luoiKeys) {
                const index = luoiKey.split("_")[1];
                const daiThreshold = config[`set_light_dai_luoi_${index}`] || CURTAIN_CONFIG.DEFAULT_THRESHOLDS.LIGHT_DAI;
                const thuThreshold = config[`set_light_thu_luoi_${index}`] || CURTAIN_CONFIG.DEFAULT_THRESHOLDS.LIGHT_THU;
                const indoorThuThreshold = config[`set_light_indoor_thu_luoi_${index}`] || CURTAIN_CONFIG.DEFAULT_THRESHOLDS.LIGHT_INDOOR_THU;
                const toleranceMinutes = config[`set_tolerance_light_luoi_${index}`] || CURTAIN_CONFIG.DEFAULT_THRESHOLDS.TOLERANCE_TIME;

                // Current coil states
                const mapping = CURTAIN_CONFIG.LUOI_MAPPING[luoiKey as keyof typeof CURTAIN_CONFIG.LUOI_MAPPING];
                const currentThuState = mapping ? (deviceStatus[mapping.thu] || false) : false;
                const currentDaiState = mapping ? (deviceStatus[mapping.dai] || false) : false;

                // Determine desired action
                let desiredAction = "none";
                if (lightOutdoor >= daiThreshold) {
                    desiredAction = currentDaiState ? "already_dai" : "dai";
                } else if (lightOutdoor <= thuThreshold) {
                    desiredAction = currentThuState ? "already_thu" : "thu";
                }

                // Find tolerance timer for this luoi
                const timer = toleranceTimers.find((t: any) => t.luoiId === luoiKey);
                const timerInfo = timer ? {
                    targetAction: timer.targetAction,
                    lightValue: timer.lightValue,
                    startTime: timer.startTime,
                    elapsedMs: Date.now() - timer.startTime,
                    elapsedMinutes: Math.round((Date.now() - timer.startTime) / 60000 * 10) / 10,
                    toleranceMinutes: toleranceMinutes
                } : null;

                luoiDetails[luoiKey] = {
                    thresholds: {
                        light_dai: daiThreshold,
                        light_thu: thuThreshold,
                        light_indoor_thu: indoorThuThreshold,
                        tolerance_minutes: toleranceMinutes
                    },
                    currentState: {
                        thu: currentThuState,
                        dai: currentDaiState,
                        status: currentDaiState ? "EXTENDED" : currentThuState ? "RETRACTED" : "IDLE"
                    },
                    desiredAction: desiredAction,
                    toleranceTimer: timerInfo
                };
            }

            return {
                enabled: true,
                light_outdoor: lightOutdoor,
                light_indoor: lightIndoor,
                activeToleranceTimers: toleranceTimers.length,
                luoi: luoiDetails
            };

        } catch (error) {
            return {
                enabled: true,
                error: `Curtain debug info error: ${(error as Error).message}`
            };
        }
    }

    /**
     * Get current control status
     */
    getControlStatus(): {
        isActive: boolean;
        pollingInterval: number;
        lastExecution: number;
        modbusStatus: string;
    } {
        return {
            isActive: this.controlActiveState,
            pollingInterval: this.pollingInterval,
            lastExecution: this.flowContext.get(CONTEXT_KEYS.LAST_CONTROL_EXECUTION) || 0,
            modbusStatus: this.modbusService.getStatus()
        };
    }
}
