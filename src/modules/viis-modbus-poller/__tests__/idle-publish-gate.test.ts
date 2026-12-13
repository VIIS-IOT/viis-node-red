jest.mock("../../../core/client-registry", () => ({
  __esModule: true,
  default: {
    getModbusClientV2: jest.fn(),
    releaseClientV2: jest.fn(),
    initializeMultiBoardConfig: jest.fn(),
  },
}));

import ClientRegistry from "../../../core/client-registry";
import { applyIdleGate, createIdleGateState, parseIdlePublishConfig, resolveGatedKeys } from "../services/idle-publish-gate";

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
    const config = parseIdlePublishConfig(RAW_CONFIG)!;
    const gatedKeys = resolveGatedKeys(config, POLL_GROUPS);
    const state = createIdleGateState();
    const thresholds = { ph: 0.1 };
    const tick = (now: number, ph: number, pump: boolean) =>
      applyIdleGate({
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
    expect(parseIdlePublishConfig(undefined)).toBeNull();
    expect(parseIdlePublishConfig({ activeKeys: ["pump_main"] })).toBeNull();
    expect(parseIdlePublishConfig({ ...RAW_CONFIG, enabled: false })).toBeNull();
  });

  it("filters only the ThingsBoard output: local MQTT still gets every threshold change", async () => {
    let clock = 1_792_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => (clock += 2000));
    const readings = [650, 690, 650];
    let index = 0;
    (ClientRegistry.getModbusClientV2 as jest.Mock).mockResolvedValue({
      readInputRegisters: jest.fn(async (address: number) => ({ address, data: [readings[index++]] })),
      readCoils: jest.fn(),
      readHoldingRegisters: jest.fn(),
    });
    const globals: Record<string, unknown> = {
      device_id: "device-1",
      modbusMappings: { board1: { inputRegisters: { ph: 10 }, holdingRegisters: {}, coils: {} } },
      modbusPollGroups: { sensors: { interval: 1, input: ["ph"] } },
      modbusPublishThresholds: { ph: 10 },
      modbus_idle_publish: JSON.stringify({ activeKeys: ["pump_main"], gatedKeys: ["ph"] }),
      coilRegisterData: { pump_main: false },
    };
    let NodeCtor: any;
    registerViisModbusPoller({
      nodes: {
        createNode(node: any) {
          node.on = (event: string, handler: any) => { node[event] = handler; };
          node.status = node.warn = node.error = node.log = jest.fn();
          node.context = () => ({ global: { get: (key: string) => globals[key], set: jest.fn() } });
        },
        registerType(_name: string, ctor: any) { NodeCtor = ctor; },
      },
    });
    const node: any = {};
    NodeCtor.call(node, { id: "poller-1", boardId: "board1", enableDiagnostics: false });
    const outputs: any[][] = [];
    for (let i = 0; i < 3; i += 1) {
      await node.input({}, (messages: any[]) => outputs.push(messages), () => undefined);
    }

    expect(outputs.map(([local]) => local?.payload.ph)).toEqual([650, 690, 650]);
    expect(outputs.map(([, cloud]) => (cloud?.payload.values ?? cloud?.payload)?.ph ?? null)).toEqual([650, null, null]);
    jest.restoreAllMocks();
  });
});
