"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfigAlertService = exports.ALERT_DELAY_MS = void 0;
/**
 * Tells the customer (app push + in-app notification) when a control section stops because of a wrong setting,
 * and again when it is fixed. Before this, a bad value silently stopped automation and only the Node-RED log knew.
 *
 * - One alert per section per change (Pending when it breaks, Clear when it is fixed), never every 10 s.
 * - A section must stay invalid for ALERT_DELAY_MS first: a program hand-over can leave the config half-written
 *   for a few seconds, which is not worth a notification.
 * - Uses the same backend endpoint as the schedule executor (POST /api/v2/alarm/notification-by-token).
 * - Runs in the background: the control cycle never waits for the server (a slow server must not delay control).
 */
const axios_1 = __importDefault(require("axios"));
exports.ALERT_DELAY_MS = 30000;
const SECTION_LABEL = {
    fan: "Quạt lớn",
    fanDao: "Quạt đảo",
    waterPump: "Tường nước",
    curtain: "Lưới cắt nắng",
};
const KEY_LABEL = {
    set_mode_fan: "Chế độ quạt lớn",
    set_auto_mode_fan: "Kiểu tự động quạt lớn",
    set_gr_alternate_fan: "Số quạt mỗi nhóm luân phiên",
    set_time_alternate_fan: "Thời gian luân phiên (phút)",
    set_mode_fan_dao: "Chế độ quạt đảo",
    set_auto_mode_fan_dao: "Kiểu tự động quạt đảo",
    set_time_fan_dao_on: "Thời gian quạt đảo chạy (phút)",
    set_time_fan_dao_off: "Thời gian quạt đảo nghỉ (phút)",
    set_mode_tuong_nuoc: "Chế độ tường nước",
    set_threshold_low_water_bump: "Ngưỡng ẩm bật tường nước",
    set_threshold_high_water_bump: "Ngưỡng ẩm tắt tường nước",
    set_mode_luoi: "Chế độ lưới",
};
class ConfigAlertService {
    constructor(getEnv, logger, post = defaultPost) {
        this.getEnv = getEnv;
        this.logger = logger;
        this.post = post;
        this.states = {};
        this.inFlight = new Set();
    }
    /** Call once per control cycle for every section with its current problems (empty = OK). */
    async update(section, issues, now = Date.now()) {
        if (this.inFlight.has(section))
            return; // previous send still waiting on the server: never queue duplicates
        this.inFlight.add(section);
        try {
            await this.updateSection(section, issues, now);
        }
        finally {
            this.inFlight.delete(section);
        }
    }
    async updateSection(section, issues, now) {
        const state = this.states[section] || (this.states[section] = { invalidSince: null, alerted: false });
        if (issues.length > 0) {
            if (state.invalidSince === null)
                state.invalidSince = now;
            if (!state.alerted && now - state.invalidSince >= exports.ALERT_DELAY_MS) {
                state.alerted = await this.send(section, "Pending", this.problemMessage(section, issues));
            }
            return;
        }
        if (state.alerted) {
            const cleared = await this.send(section, "Clear", `${SECTION_LABEL[section]}: cài đặt đã hợp lệ, điều khiển tự động chạy lại.`);
            if (!cleared)
                return; // retry next cycle
        }
        state.invalidSince = null;
        state.alerted = false;
    }
    problemMessage(section, issues) {
        const details = issues
            .map((i) => `${KEY_LABEL[i.key] || i.key} đang là ${JSON.stringify(i.value)}, cần ${i.allowed}`)
            .join("; ");
        return `${SECTION_LABEL[section]} đã tạm dừng tự động vì cài đặt chưa hợp lệ: ${details}. `
            + `Các nhóm khác vẫn chạy bình thường. Vui lòng sửa trong chương trình/cài đặt của thiết bị.`;
    }
    async send(section, status, message) {
        const env = this.getEnv();
        if (!env.backendUrl || !env.deviceAccessToken) {
            this.logger.warn(`Config alert not sent (no backend/token): ${message}`);
            return false;
        }
        const body = {
            id: env.deviceId,
            msg: message,
            message_key: null,
            message_params: null,
            message_locale: "vi-VN",
            severity: status === "Pending" ? "warning" : "notification",
            trigger_time: new Date().toISOString(),
            tb_alarm_id: `auto-control-config-${section}`,
            alarm_status: status,
            clear_by: status === "Clear" ? "Value" : "",
            clear_by_user_id: "",
            entity: env.deviceId,
        };
        try {
            await this.post(`${env.backendUrl}/api/v2/alarm/notification-by-token`, body, env.deviceAccessToken);
            this.logger.warn(`Config alert ${status} sent for ${section}: ${message}`);
            return true;
        }
        catch (error) {
            this.logger.error(`Config alert ${status} for ${section} failed: ${error.message}`);
            return false;
        }
    }
}
exports.ConfigAlertService = ConfigAlertService;
async function defaultPost(url, body, token) {
    const res = await axios_1.default.post(url, body, { params: { device_access_token: token }, timeout: 30000 });
    if (res.status !== 200 && res.status !== 201)
        throw new Error(`HTTP ${res.status}`);
}
