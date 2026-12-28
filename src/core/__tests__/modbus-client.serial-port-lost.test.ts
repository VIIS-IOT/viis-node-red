import { ConnectionState, ModbusClientCore } from "../modbus-client";

/**
 * Gateway "Vườn VIP Minh", 22-27/12/2026: the USB-RS485 adapter dropped off the bus. Every queued request
 * held the queue for its own 3 s reopen attempt, so one schedule write took ~92 s and later programs were missed.
 */
const PORT_MISSING = "Error: No such device or address, cannot open /dev/ttyUSB0";

function makeClient(overrides: Record<string, unknown> = {}) {
  const c: any = Object.create(ModbusClientCore.prototype);
  Object.assign(c, {
    node: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn() },
    diagnostic: { emit: jest.fn() },
    config: { type: "RTU", serialPort: "/dev/ttyUSB0", baudRate: 115200, unitId: 3, readTimeout: 5000, writeTimeout: 5000, maxRetries: 3 },
    client: { isOpen: false, setID: jest.fn(), readCoils: jest.fn().mockResolvedValue({ data: [true] }), writeCoil: jest.fn().mockResolvedValue({}) },
    isConnected: false,
    isShuttingDown: false,
    connectionState: ConnectionState.ERROR,
    stateHistory: [],
    requestQueue: Promise.resolve(),
    queueLength: 0,
    consecutiveErrors: 0,
    lastSuccessfulIoByUnit: new Map(),
    unansweredByUnit: new Map(),
    emit: jest.fn(),
    ensureCleanConnection: jest.fn().mockResolvedValue(undefined),
    initializeClient: jest.fn().mockRejectedValue(new Error(PORT_MISSING)),
    ...overrides,
  });
  return c;
}

const plugIn = (c: any) => {
  c.initializeClient = jest.fn().mockImplementation(async () => {
    c.isConnected = true;
    c.client.isOpen = true;
  });
};

describe("ModbusClientCore with the serial port gone", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it("fails a write queued behind ten polls within seconds, with the real reason", async () => {
    const c = makeClient();
    for (let i = 0; i < 10; i++) c.readCoils(i, 1).catch(() => undefined);
    const started = Date.now();
    let failure: { after: number; message: string } | undefined;
    c.writeCoil(39, true).catch((e: Error) => { failure = { after: Date.now() - started, message: e.message }; });

    await jest.advanceTimersByTimeAsync(60000);

    expect(failure?.message).toContain("cannot open /dev/ttyUSB0");
    expect(failure?.after).toBeLessThan(7000);
  });

  it("logs the failed opening once, not every read skipped after it", async () => {
    const c = makeClient();
    for (let i = 0; i < 10; i++) c.readCoils(i, 1).catch(() => undefined);
    c.writeCoil(39, true).catch(() => undefined);

    await jest.advanceTimersByTimeAsync(3500);

    const logged = c.diagnostic.emit.mock.calls.map((call: unknown[]) => call[1]).filter((e: string) => e.endsWith("_failed"));
    expect(logged).toEqual(["modbus.read_failed", "modbus.write_failed"]);
  });

  it("uses the port again as soon as it is back", async () => {
    const c = makeClient();
    c.readCoils(0, 1).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(4000);

    plugIn(c);
    await jest.advanceTimersByTimeAsync(1000);
    const read = c.readCoils(0, 1);
    await jest.advanceTimersByTimeAsync(0);

    await expect(read).resolves.toEqual({ address: 0, data: [true] });
  });

  it("leaves TCP boards as they were: every request makes its own two attempts", async () => {
    const c = makeClient({
      config: { type: "TCP", host: "10.0.0.5", tcpPort: 502, unitId: 1 },
      initializeClient: jest.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
    });
    c.readCoils(0, 1).catch(() => undefined);
    c.readCoils(1, 1).catch(() => undefined);

    await jest.advanceTimersByTimeAsync(20000);

    expect(c.initializeClient).toHaveBeenCalledTimes(4);
  });
});

describe("ModbusClientCore USB recovery", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const makeRecovering = () => makeClient({
    recoveryLockPromise: null,
    MAX_CONSECUTIVE_ERRORS: 5,
    USB_SERIAL_ERRORS: ["EPIPE"],
    forceClosePort: jest.fn().mockResolvedValue(undefined),
    tryUsbDriverReset: jest.fn().mockResolvedValue(false),
  });

  // 23/11/2026: after the adapter was plugged back in, this loop unbound the healthy device 8 times in 40 s.
  it("does not reset the adapter again once the port is open", async () => {
    const c = makeRecovering();
    c.attemptPortRecovery().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(5000);
    expect(c.tryUsbDriverReset).toHaveBeenCalledTimes(1);

    c.isConnected = true; // a poll reopened the port meanwhile
    c.client.isOpen = true;
    await jest.advanceTimersByTimeAsync(60000);

    expect(c.tryUsbDriverReset).toHaveBeenCalledTimes(1);
  });

  it("keeps a single recovery loop however many errors arrive", async () => {
    const c = makeRecovering();
    const usbErrors = () => { for (let i = 0; i < 5; i++) c.handleError(new Error("EPIPE")); };
    usbErrors();
    await jest.advanceTimersByTimeAsync(5000);
    usbErrors(); // while the next try of the first loop is waiting
    await jest.advanceTimersByTimeAsync(60000);

    // one loop = one try per ~13 s (3 s settle + 10 s wait)
    expect(c.tryUsbDriverReset.mock.calls.length).toBeLessThanOrEqual(6);
  });
});

describe("ModbusClientCore.getDiagnosticStatus", () => {
  it("counts distinct silent addresses until the board answers anything", async () => {
    const answers: Record<number, () => Promise<unknown>> = {
      1: () => Promise.reject(new Error("Timed out")),
      2: () => Promise.reject(new Error("Timed out")),
      3: () => Promise.reject(Object.assign(new Error("Modbus exception 2: Illegal data address"), { modbusCode: 2 })),
    };
    const c = makeClient({ ensureConnected: jest.fn().mockResolvedValue(undefined), handleError: jest.fn() });
    c.client.readCoils = (address: number) => answers[address]();
    const read = (address: number) => c.readCoils(address, 1).catch(() => undefined);

    await read(1); await read(1); await read(2);
    expect(c.getDiagnosticStatus(3).unansweredAddresses).toBe(2);

    await read(3); // an exception is an answer
    expect(c.getDiagnosticStatus(3).unansweredAddresses).toBe(0);
  });
});
