import { describe, it, expect, jest } from "@jest/globals";
import { ConfigAlertService, ALERT_DELAY_MS } from "../services/configAlertService";

const env = () => ({ backendUrl: "https://backend.test", deviceAccessToken: "token", deviceId: "dev-1" });
const issue = { section: "fan" as const, key: "set_gr_alternate_fan", value: 0, allowed: "1, 2, 3, 4 hoặc 6 quạt mỗi nhóm" };

describe("ConfigAlertService — customer is told once when a section stops, and when it is fixed", () => {
    it("ignores a short hand-over glitch, alerts once after the delay, clears once when fixed", async () => {
        const post = jest.fn(async (_url: string, _body: any, _token: string) => undefined);
        const alerts = new ConfigAlertService(env, { warn: () => undefined, error: () => undefined }, post);
        const t0 = 1_000_000;

        await alerts.update("fan", [issue], t0);                       // hand-over: config half-written
        await alerts.update("fan", [], t0 + 5_000);                     // next program fixed it within seconds
        expect(post).not.toHaveBeenCalled();

        await alerts.update("fan", [issue], t0 + 10_000);               // really broken from here
        await alerts.update("fan", [issue], t0 + 10_000 + ALERT_DELAY_MS - 1);
        expect(post).not.toHaveBeenCalled();
        await alerts.update("fan", [issue], t0 + 10_000 + ALERT_DELAY_MS);
        await alerts.update("fan", [issue], t0 + 10_000 + ALERT_DELAY_MS * 3); // still broken: no repeat
        expect(post).toHaveBeenCalledTimes(1);
        const pending = post.mock.calls[0][1];
        expect(pending.alarm_status).toBe("Pending");
        expect(pending.tb_alarm_id).toBe("auto-control-config-fan");
        expect(pending.msg).toContain("Số quạt mỗi nhóm luân phiên đang là 0");
        expect(pending.msg).toContain("Các nhóm khác vẫn chạy bình thường");

        await alerts.update("fan", [], t0 + 10_000 + ALERT_DELAY_MS * 4); // customer fixed the setting
        await alerts.update("fan", [], t0 + 10_000 + ALERT_DELAY_MS * 5);
        expect(post).toHaveBeenCalledTimes(2);
        expect(post.mock.calls[1][1].alarm_status).toBe("Clear");
    });
});
