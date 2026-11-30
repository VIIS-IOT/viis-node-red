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
import axios from "axios";
import type { ConfigIssue, ConfigSection } from "./configService";

export const ALERT_DELAY_MS = 30_000;

const SECTION_LABEL: Record<ConfigSection, string> = {
    fan: "Quạt lớn",
    fanDao: "Quạt đảo",
    waterPump: "Tường nước",
    curtain: "Lưới cắt nắng",
};

const KEY_LABEL: Record<string, string> = {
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

interface SectionState { invalidSince: number | null; alerted: boolean }

export interface ConfigAlertEnv {
    backendUrl: string;
    deviceAccessToken: string;
    deviceId: string;
}

export class ConfigAlertService {
    private states: Partial<Record<ConfigSection, SectionState>> = {};
    private inFlight = new Set<ConfigSection>();

    constructor(
        private readonly getEnv: () => ConfigAlertEnv,
        private readonly logger: { warn: (m: string) => void; error: (m: string) => void },
        private readonly post: (url: string, body: any, token: string) => Promise<void> = defaultPost,
    ) {}

    /** Call once per control cycle for every section with its current problems (empty = OK). */
    async update(section: ConfigSection, issues: ConfigIssue[], now: number = Date.now()): Promise<void> {
        if (this.inFlight.has(section)) return; // previous send still waiting on the server: never queue duplicates
        this.inFlight.add(section);
        try {
            await this.updateSection(section, issues, now);
        } finally {
            this.inFlight.delete(section);
        }
    }

    private async updateSection(section: ConfigSection, issues: ConfigIssue[], now: number): Promise<void> {
        const state = this.states[section] || (this.states[section] = { invalidSince: null, alerted: false });
        if (issues.length > 0) {
            if (state.invalidSince === null) state.invalidSince = now;
            if (!state.alerted && now - state.invalidSince >= ALERT_DELAY_MS) {
                state.alerted = await this.send(section, "Pending", this.problemMessage(section, issues));
            }
            return;
        }
        if (state.alerted) {
            const cleared = await this.send(section, "Clear", `${SECTION_LABEL[section]}: cài đặt đã hợp lệ, điều khiển tự động chạy lại.`);
            if (!cleared) return; // retry next cycle
        }
        state.invalidSince = null;
        state.alerted = false;
    }

    problemMessage(section: ConfigSection, issues: ConfigIssue[]): string {
        const details = issues
            .map((i) => `${KEY_LABEL[i.key] || i.key} đang là ${JSON.stringify(i.value)}, cần ${i.allowed}`)
            .join("; ");
        return `${SECTION_LABEL[section]} đã tạm dừng tự động vì cài đặt chưa hợp lệ: ${details}. `
            + `Các nhóm khác vẫn chạy bình thường. Vui lòng sửa trong chương trình/cài đặt của thiết bị.`;
    }

    private async send(section: ConfigSection, status: "Pending" | "Clear", message: string): Promise<boolean> {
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
        } catch (error) {
            this.logger.error(`Config alert ${status} for ${section} failed: ${(error as Error).message}`);
            return false;
        }
    }
}

async function defaultPost(url: string, body: any, token: string): Promise<void> {
    const res = await axios.post(url, body, { params: { device_access_token: token }, timeout: 30_000 });
    if (res.status !== 200 && res.status !== 201) throw new Error(`HTTP ${res.status}`);
}
