/**
 * Configuration Service for VIIS Auto Microclimate Control Node
 * Handles reading and validating configuration from global variables
 */

import {
    IConfigService,
    AutoControlConfig,
    ServiceOptions,
    ILogger
} from "../interfaces/types";
import { CONTEXT_KEYS, CONFIG_KEYS, ERROR_MESSAGES } from "../constants";
import { Logger } from "../utils/logger";

export type ConfigSection = "fan" | "fanDao" | "waterPump" | "curtain";
export interface ConfigIssue { section: ConfigSection; key: string; value: any; allowed: string }

export class ConfigService implements IConfigService {
    private globalContext: any;
    private logger: ILogger;
    private cachedConfig: AutoControlConfig | null = null;
    private lastConfigUpdate: number = 0;
    private readonly CONFIG_CACHE_TTL = 30000; // 30 seconds
    private readonly CONFIG_UPDATED_AT_KEY = "configKeyValuesUpdatedAt";

    constructor(options: ServiceOptions) {
        this.globalContext = options.globalContext;
        this.logger = new Logger(options.node, options.nodeId);
    }

    /**
     * Get current configuration from global variables
     */
    getConfig(): AutoControlConfig {
        try {
            // Check if cached config is still valid
            if (this.cachedConfig && this.isCacheValid()) {
                return this.cachedConfig;
            }

            // Read fresh config from global context
            const configKeyValues = this.globalContext.get(CONTEXT_KEYS.GLOBAL_CONFIG_VALUES) || {};

            if (!configKeyValues || typeof configKeyValues !== 'object') {
                this.logger.warn("No configuration found in global context, using defaults");
                return this.getDefaultConfig();
            }

            // Extract only the keys we care about
            const config: AutoControlConfig = {};

            CONFIG_KEYS.forEach(key => {
                if (configKeyValues.hasOwnProperty(key)) {
                    config[key] = configKeyValues[key];
                }
            });

            // Validate and apply defaults for missing values
            this.applyDefaults(config);

            // Cache the config
            this.cachedConfig = config;
            this.lastConfigUpdate = Date.now();

            this.logger.debug(`Configuration loaded: ${JSON.stringify(config)}`);
            return config;

        } catch (error) {
            this.logger.error(`${ERROR_MESSAGES.CONFIG_READ_ERROR}: ${(error as Error).message}`);
            return this.getDefaultConfig();
        }
    }

    /**
     * Check if configuration is valid (all sections). Kept for callers that need one answer;
     * the control cycle validates each section on its own so one bad value never stops the others.
     */
    isConfigValid(): boolean {
        return this.isFanConfigValid() && this.isFanDaoConfigValid()
            && this.isWaterPumpConfigValid() && this.isCurtainConfigValid();
    }

    /** Numbers may arrive as numeric strings or as booleans (a reset with an unknown type writes false). */
    private toNum(value: any): number | undefined {
        if (value === undefined || value === null || value === "") return undefined;
        if (typeof value === "boolean") return value ? 1 : 0;
        const n = Number(value);
        return Number.isFinite(n) ? n : NaN;
    }

    /**
     * Problems of one section: key, value and the allowed values. Rules only apply to what is switched on,
     * e.g. alternate group/time only in rotation mode, circulation-fan times only when circulation fans are on.
     */
    getSectionIssues(section: ConfigSection): ConfigIssue[] {
        const config = this.getConfig() as Record<string, any>;
        const issues: ConfigIssue[] = [];
        const v = (key: string) => this.toNum(config[key]);
        const check = (key: string, ok: (n: number) => boolean, allowed: string) => {
            const n = v(key);
            if (n !== undefined && !ok(n)) issues.push({ section, key, value: config[key], allowed });
        };
        const oneOf = (list: number[]) => (n: number) => list.includes(n);
        const range = (lo: number, hi: number) => (n: number) => n >= lo && n <= hi;
        const positive = (n: number) => n > 0;
        const nonNegative = (n: number) => n >= 0;

        if (section === "fan") {
            check("set_mode_fan", oneOf([0, 1]), "0 (tắt) hoặc 1 (bật)");
            if (v("set_mode_fan") !== 1) return issues;
            check("set_auto_mode_fan", oneOf([0, 1]), "0 (theo ngưỡng) hoặc 1 (luân phiên)");
            for (const k of ["set_k1_fan", "set_k2_fan", "set_k3_fan", "set_k4_fan"]) check(k, range(0, 100), "0–100");
            if (v("set_auto_mode_fan") === 1) {
                check("set_gr_alternate_fan", oneOf([1, 2, 3, 4, 6]), "1, 2, 3, 4 hoặc 6 quạt mỗi nhóm");
                check("set_time_alternate_fan", positive, "lớn hơn 0 phút");
            }
        } else if (section === "fanDao") {
            check("set_mode_fan_dao", oneOf([0, 1]), "0 (tắt) hoặc 1 (bật)");
            if (v("set_mode_fan_dao") !== 1) return issues;
            check("set_auto_mode_fan_dao", oneOf([0, 1, 2]), "1 (đồng bộ) hoặc 2 (cuốn chiếu)");
            check("set_time_fan_dao_on", positive, "lớn hơn 0 phút");
            check("set_time_fan_dao_off", positive, "lớn hơn 0 phút");
        } else if (section === "waterPump") {
            check("set_mode_tuong_nuoc", oneOf([0, 1]), "0 (tắt) hoặc 1 (bật)");
            check("set_threshold_low_water_bump", range(0, 100), "0–100");
            check("set_threshold_high_water_bump", range(0, 100), "0–100");
        } else if (section === "curtain") {
            check("set_mode_luoi", oneOf([0, 1]), "0 hoặc 1");
            for (const i of [1, 2, 3, 4]) {
                check(`set_light_dai_luoi_${i}`, nonNegative, ">= 0");
                check(`set_light_thu_luoi_${i}`, nonNegative, ">= 0");
                check(`set_tolerance_light_luoi_${i}`, nonNegative, ">= 0");
            }
        }
        return issues;
    }

    private isSectionValid(section: ConfigSection): boolean {
        try {
            const issues = this.getSectionIssues(section);
            if (issues.length > 0) {
                this.logger.warn(`Invalid ${section} config: ${issues.map(i => `${i.key}=${JSON.stringify(i.value)} (cần ${i.allowed})`).join("; ")}`);
            }
            return issues.length === 0;
        } catch (error) {
            this.logger.error(`${section} config validation error: ${(error as Error).message}`);
            return false;
        }
    }

    /** Big fans (circulation fans are a separate section). */
    isFanConfigValid(): boolean {
        return this.isSectionValid("fan");
    }

    /** Circulation fans (quạt đảo). */
    isFanDaoConfigValid(): boolean {
        return this.isSectionValid("fanDao");
    }

    /** Wall pump (tường nước). */
    isWaterPumpConfigValid(): boolean {
        return this.isSectionValid("waterPump");
    }

    /** Curtains (lưới). */
    isCurtainConfigValid(): boolean {
        return this.isSectionValid("curtain");
    }

    /**
     * Get a specific configuration value
     */
    getConfigValue<T>(key: keyof AutoControlConfig): T | undefined {
        const config = this.getConfig();
        return config[key] as T;
    }

    /**
     * Check if cached config is still valid
     */
    private isCacheValid(): boolean {
        const latestConfigUpdateMarker = Number(this.globalContext.get(this.CONFIG_UPDATED_AT_KEY) || 0);
        if (latestConfigUpdateMarker > this.lastConfigUpdate) {
            return false;
        }

        const now = Date.now();
        return (now - this.lastConfigUpdate) < this.CONFIG_CACHE_TTL;
    }

    /**
     * Apply default values for missing configuration
     */
    private applyDefaults(config: AutoControlConfig): void {
        // Fan control defaults
        if (config.set_mode_fan === undefined) config.set_mode_fan = 0;
        if (config.set_auto_mode_fan === undefined) config.set_auto_mode_fan = 1;
        if (config.set_k1_fan === undefined) config.set_k1_fan = 25;
        if (config.set_k2_fan === undefined) config.set_k2_fan = 30;
        if (config.set_k3_fan === undefined) config.set_k3_fan = 35;
        if (config.set_k4_fan === undefined) config.set_k4_fan = 40;
        if (config.set_gr_alternate_fan === undefined) config.set_gr_alternate_fan = 2;
        if (config.set_time_alternate_fan === undefined) config.set_time_alternate_fan = 15;

        // Fan dao defaults
        if (config.set_mode_fan_dao === undefined) config.set_mode_fan_dao = 0;
        if (config.set_auto_mode_fan_dao === undefined) config.set_auto_mode_fan_dao = 1;
        if (config.set_time_fan_dao_on === undefined) config.set_time_fan_dao_on = 5;
        if (config.set_time_fan_dao_off === undefined) config.set_time_fan_dao_off = 30;

        // Water pump defaults
        if (config.set_mode_tuong_nuoc === undefined) config.set_mode_tuong_nuoc = 0;
        if (config.set_threshold_low_water_bump === undefined) config.set_threshold_low_water_bump = 60;
        if (config.set_threshold_high_water_bump === undefined) config.set_threshold_high_water_bump = 80;

        // Curtain defaults
        if (config.set_mode_luoi === undefined) config.set_mode_luoi = 0;
        if (config.set_light_dai_luoi_1 === undefined) config.set_light_dai_luoi_1 = 50000;
        if (config.set_light_thu_luoi_1 === undefined) config.set_light_thu_luoi_1 = 30000;
        if (config.set_tolerance_light_luoi_1 === undefined) config.set_tolerance_light_luoi_1 = 5;
        if (config.set_light_dai_luoi_2 === undefined) config.set_light_dai_luoi_2 = 50000;
        if (config.set_light_thu_luoi_2 === undefined) config.set_light_thu_luoi_2 = 30000;
        if (config.set_tolerance_light_luoi_2 === undefined) config.set_tolerance_light_luoi_2 = 5;
        if (config.set_light_dai_luoi_3 === undefined) config.set_light_dai_luoi_3 = 50000;
        if (config.set_light_thu_luoi_3 === undefined) config.set_light_thu_luoi_3 = 30000;
        if (config.set_light_indoor_thu_luoi_3 === undefined) config.set_light_indoor_thu_luoi_3 = 15000;
        if (config.set_tolerance_light_luoi_3 === undefined) config.set_tolerance_light_luoi_3 = 5;
        if (config.set_light_dai_luoi_4 === undefined) config.set_light_dai_luoi_4 = 50000;
        if (config.set_light_thu_luoi_4 === undefined) config.set_light_thu_luoi_4 = 30000;
        if (config.set_light_indoor_thu_luoi_4 === undefined) config.set_light_indoor_thu_luoi_4 = 15000;
        if (config.set_tolerance_light_luoi_4 === undefined) config.set_tolerance_light_luoi_4 = 5;
    }

    /**
     * Get default configuration
     */
    private getDefaultConfig(): AutoControlConfig {
        const defaultConfig: AutoControlConfig = {};
        this.applyDefaults(defaultConfig);
        return defaultConfig;
    }

    /**
     * Invalidate cache to force config reload
     */
    invalidateCache(): void {
        this.cachedConfig = null;
        this.lastConfigUpdate = 0;
    }
}
