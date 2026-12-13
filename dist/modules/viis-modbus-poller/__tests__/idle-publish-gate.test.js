"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
jest.mock("../../../core/client-registry", () => ({
    __esModule: true,
    default: {
        getModbusClientV2: jest.fn(),
        releaseClientV2: jest.fn(),
        initializeMultiBoardConfig: jest.fn(),
    },
}));
const client_registry_1 = __importDefault(require("../../../core/client-registry"));
const idle_publish_gate_1 = require("../services/idle-publish-gate");
const registerViisModbusPoller = require("../viis-modbus-poller");
const RAW_CONFIG = {
    activeKeys: ["pump_main"],
    gatedGroups: ["sensors"],
    graceMs: 120000,
    heartbeatMs: 600000,
    idleThresholdFactor: 5,
};
const POLL_GROUPS = { control: { interval: 2000, coils: ["pump_main"] }, sensors: { interval: 2000, input: ["ph"] } };
describe("idle publish gate (cloud only)", () => {
    it("drops idle sensor noise, keeps big moves and the heartbeat, and sends normally while running and in the grace", () => {
        const config = (0, idle_publish_gate_1.parseIdlePublishConfig)(RAW_CONFIG);
        const gatedKeys = (0, idle_publish_gate_1.resolveGatedKeys)(config, POLL_GROUPS);
        const state = (0, idle_publish_gate_1.createIdleGateState)();
        const thresholds = { ph: 0.1 };
        const tick = (now, ph, pump) => (0, idle_publish_gate_1.applyIdleGate)({
            config,
            gatedKeys,
            state,
            currentValues: { pump_main: pump, ph },
            latestData: { pump_main: pump, ph },
            changedData: { pump_main: pump, ph },
            thresholds,
            now,
        }).values;
        expect(tick(0, 6.5, false)).toEqual({ pump_main: false, ph: 6.5 }); // first value always goes up
        expect(tick(2000, 6.9, false)).toEqual({ pump_main: false }); // idle noise 0.4 < 5 x 0.1
        expect(tick(4000, 7.1, false)).toEqual({ pump_main: false, ph: 7.1 }); // idle move 0.6 >= 0.5
        expect(tick(6000, 7.2, false)).toEqual({ pump_main: false }); // idle 0.1: waits for the heartbeat
        expect(tick(604000, 7.15, false)).toEqual({ pump_main: false }); // heartbeat due but moved < threshold
        expect(tick(606000, 7.25, false)).toEqual({ pump_main: false, ph: 7.25 }); // heartbeat due and moved 0.15
        expect(tick(608000, 7.4, true)).toEqual({ pump_main: true, ph: 7.4 }); // running: normal threshold
        expect(tick(610000, 7.55, false)).toEqual({ pump_main: false, ph: 7.55 }); // pump off, inside the 2 min grace
        expect(tick(731000, 7.7, false)).toEqual({ pump_main: false }); // grace over: idle again
    });
    it("is off unless both active and gated keys are configured", () => {
        expect((0, idle_publish_gate_1.parseIdlePublishConfig)(undefined)).toBeNull();
        expect((0, idle_publish_gate_1.parseIdlePublishConfig)({ activeKeys: ["pump_main"] })).toBeNull();
        expect((0, idle_publish_gate_1.parseIdlePublishConfig)(Object.assign(Object.assign({}, RAW_CONFIG), { enabled: false }))).toBeNull();
    });
    it("filters only the ThingsBoard output: local MQTT still gets every threshold change", async () => {
        let clock = 1792000000000;
        jest.spyOn(Date, "now").mockImplementation(() => (clock += 2000));
        const readings = [650, 690, 650];
        let index = 0;
        client_registry_1.default.getModbusClientV2.mockResolvedValue({
            readInputRegisters: jest.fn(async (address) => ({ address, data: [readings[index++]] })),
            readCoils: jest.fn(),
            readHoldingRegisters: jest.fn(),
        });
        const globals = {
            device_id: "device-1",
            modbusMappings: { board1: { inputRegisters: { ph: 10 }, holdingRegisters: {}, coils: {} } },
            modbusPollGroups: { sensors: { interval: 1, input: ["ph"] } },
            modbusPublishThresholds: { ph: 10 },
            modbus_idle_publish: JSON.stringify({ activeKeys: ["pump_main"], gatedKeys: ["ph"] }),
            coilRegisterData: { pump_main: false },
        };
        let NodeCtor;
        registerViisModbusPoller({
            nodes: {
                createNode(node) {
                    node.on = (event, handler) => { node[event] = handler; };
                    node.status = node.warn = node.error = node.log = jest.fn();
                    node.context = () => ({ global: { get: (key) => globals[key], set: jest.fn() } });
                },
                registerType(_name, ctor) { NodeCtor = ctor; },
            },
        });
        const node = {};
        NodeCtor.call(node, { id: "poller-1", boardId: "board1", enableDiagnostics: false });
        const outputs = [];
        for (let i = 0; i < 3; i += 1) {
            await node.input({}, (messages) => outputs.push(messages), () => undefined);
        }
        expect(outputs.map(([local]) => local === null || local === void 0 ? void 0 : local.payload.ph)).toEqual([650, 690, 650]);
        expect(outputs.map(([, cloud]) => { var _a, _b, _c; return (_c = (_b = ((_a = cloud === null || cloud === void 0 ? void 0 : cloud.payload.values) !== null && _a !== void 0 ? _a : cloud === null || cloud === void 0 ? void 0 : cloud.payload)) === null || _b === void 0 ? void 0 : _b.ph) !== null && _c !== void 0 ? _c : null; })).toEqual([650, null, null]);
        jest.restoreAllMocks();
    });
});
