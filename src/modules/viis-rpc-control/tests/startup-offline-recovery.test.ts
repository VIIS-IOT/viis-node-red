import { EventEmitter } from 'events';

// Fake cloud/local broker and Modbus board: only the edges are faked, the node and its RPC handler are real.
let mockBrokerOnline = true;
let mockBoardOnline = true;
jest.mock('../../../core/client-registry', () => {
    const { EventEmitter } = require('events');
    class Mqtt extends EventEmitter {
        publications: any[] = [];
        topics = new Set<string>();
        isConnected = () => mockBrokerOnline;
        waitForConnection = async (timeoutMs: number) => {
            if (mockBrokerOnline) return;
            await new Promise(resolve => setTimeout(resolve, timeoutMs));
            if (!mockBrokerOnline) throw new Error('getaddrinfo EAI_AGAIN mqtt.viis.tech');
        };
        subscribe = async (topic: string) => { this.topics.add(topic); };
        resetCircuitBreaker = () => undefined;
        disconnect = jest.fn();
        publish = async (topic: string, payload: string) => { this.publications.push({ topic, payload: JSON.parse(payload) }); };
    }
    const cloud = new Mqtt(); const local = new Mqtt();
    const board = {
        coils: new Map<number, boolean>(), writes: [] as any[],
        get isConnected() { return mockBoardOnline; },
        isConnectedCheck: () => mockBoardOnline,
        async writeCoil(address: number, value: boolean) {
            if (!mockBoardOnline) throw new Error('fake board offline');
            board.coils.set(address, value); board.writes.push({ address, value });
        },
        async readCoils(address: number) { return { data: [board.coils.get(address) ?? false] }; },
    };
    return { __esModule: true, default: {
        cloud, local, board,
        initializeMultiBoardConfig: jest.fn(),
        getModbusClientV2: jest.fn(async () => board),
        getThingsboardMqttClient: jest.fn(async () => cloud),
        getLocalMqttClient: jest.fn(async () => local),
        releaseClientV2: jest.fn(), releaseClient: jest.fn(),
    } };
});

const Registry = require('../../../core/client-registry').default;
const register = require('../viis-rpc-control');

function makeNode(role: string) {
    const globalStore = new Map<string, any>(Object.entries({
        device_id: 'fake-device', device_access_token: 'fake-token',
        modbus_boards: [{ id: 'board1', type: 'TCP', host: 'fake.invalid', tcpPort: 502, unitId: 1 }],
        modbus_default_board: 'board1',
        modbus_board1_coils: { input_pump: 1 },
    }));
    const flowStore = new Map(); const nodeStore = new Map();
    const store = (data: Map<any, any>) => ({ get: (key: string) => data.get(key), set: (key: string, value: any) => data.set(key, value) });
    let Constructor: any;
    register({ nodes: {
        createNode(node: any, config: any) {
            Object.assign(node, { id: config.id, context: () => ({ ...store(nodeStore), global: store(globalStore), flow: store(flowStore) }),
                log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn(), send: jest.fn() });
        },
        registerType(_type: string, ctor: any) { Constructor = ctor; },
    } });
    const node: any = new EventEmitter();
    Constructor.call(node, { id: 'fake-' + role, mqttBroker: role, configKeys: [], scaleConfigs: [], waterHammerDelay: 0 });
    return node;
}

// A command from the app. It reaches the node only when the client is online and subscribed, like on a real broker.
async function sendCommand(mqtt: any, params: Record<string, unknown>) {
    if (mockBrokerOnline && mqtt.topics.size) {
        mqtt.emit('mqtt-message', { message: {
            topic: 'v1/devices/me/rpc/request/123',
            message: JSON.stringify({ method: 'set_state', params: { ...params, requestId: 'fake-' + Math.floor(jest.now()) } }),
            qos: 1, retain: false,
        } });
    }
    await jest.advanceTimersByTimeAsync(5000);
}

describe('app control after a start-up without internet or without the board', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockBrokerOnline = true; mockBoardOnline = true;
        jest.clearAllMocks();
        for (const mqtt of [Registry.cloud, Registry.local]) { mqtt.removeAllListeners(); mqtt.publications.length = 0; mqtt.topics.clear(); }
        Registry.board.coils.clear(); Registry.board.writes.length = 0;
    });
    afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

    it('runs each command once when the internet comes back after boot', async () => {
        mockBrokerOnline = false;
        const node = makeNode('thingsboard');
        await jest.advanceTimersByTimeAsync(60000);
        mockBrokerOnline = true;
        Registry.cloud.emit('mqtt-status', { status: 'connected' });
        await jest.advanceTimersByTimeAsync(45000);

        await sendCommand(Registry.cloud, { input_pump: true });
        expect(Registry.board.writes).toEqual([{ address: 1, value: true }]);
        await sendCommand(Registry.cloud, { input_pump: false });
        expect(Registry.board.writes).toEqual([{ address: 1, value: true }, { address: 1, value: false }]);
        node.emit('close', () => undefined);
    });

    it('runs commands when the board answers only after boot', async () => {
        mockBoardOnline = false;
        const node = makeNode('thingsboard');
        await jest.advanceTimersByTimeAsync(60000);
        mockBoardOnline = true;

        await sendCommand(Registry.cloud, { input_pump: true });
        expect(Registry.board.writes).toEqual([{ address: 1, value: true }]);
        node.emit('close', () => undefined);
    });

    it('stops trying to subscribe once the node is closed while still offline', async () => {
        mockBrokerOnline = false;
        const node = makeNode('thingsboard');
        await jest.advanceTimersByTimeAsync(12500);
        const done = jest.fn();
        node.emit('close', done);
        await jest.advanceTimersByTimeAsync(1000);
        expect(done).toHaveBeenCalled();
        mockBrokerOnline = true;
        Registry.cloud.emit('mqtt-status', { status: 'connected' });
        await jest.advanceTimersByTimeAsync(60000);
        expect(Registry.cloud.topics.size).toBe(0);
    });
});
