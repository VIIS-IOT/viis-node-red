import { classifyCoils, impliedFinishPumpCommands } from '../schedule-coil-classify';

test('groups power, pump+channel, valve, other', () => {
    const cmds = [
        { key: 'power' },
        { key: 'main_pump' },
        { key: 'power_A1' },
        { key: 'valve_0' },
        { key: 'schedule_sync_coil' },
    ];
    const g = classifyCoils(cmds);
    expect(g.powerCoils.map(c => c.key)).toEqual(['power']);
    expect(g.pumpCoils.map(c => c.key)).toEqual(['main_pump', 'power_A1']);
    expect(g.valveCoils.map(c => c.key)).toEqual(['valve_0']);
    expect(g.otherCoils.map(c => c.key)).toEqual(['schedule_sync_coil']);
});

test('implied finish pumps add mapped main_pump when schedule only has power', () => {
    const implied = impliedFinishPumpCommands(
        [{ key: 'power', fc: 5, address: 30 }],
        { main_pump: 0, power: 30, valve_0: 10 },
    );
    expect(implied).toEqual([
        { key: 'main_pump', value: false, fc: 5, unitid: 1, address: 0, quantity: 1 },
    ]);
});

test('prefixed fertigation keys classify like unprefixed START groups', () => {
    const g = classifyCoils([
        { key: 'fertigation_control_power' },
        { key: 'fertigation_control_power_1' },
        { key: 'fertigation_control_main_pump' },
        { key: 'fertigation_control_valve_0' },
        { key: 'fertigation_protect_en_alarm' },
    ]);
    expect(g.powerCoils.map(c => c.key)).toEqual(['fertigation_control_power']);
    expect(g.pumpCoils.map(c => c.key)).toEqual(['fertigation_control_power_1', 'fertigation_control_main_pump']);
    expect(g.valveCoils.map(c => c.key)).toEqual(['fertigation_control_valve_0']);
    expect(g.otherCoils.map(c => c.key)).toEqual(['fertigation_protect_en_alarm']);
});

test('implied finish pumps skip keys already in the command list', () => {
    const implied = impliedFinishPumpCommands(
        [{ key: 'main_pump', fc: 5, address: 0 }],
        { main_pump: 0, input_pump: 1 },
    );
    expect(implied.map(c => c.key)).toEqual(['input_pump']);
});

it('treats VAN_n as valve coils, and no other key that merely contains "van"', () => {
    const { pumpCoils, valveCoils, otherCoils } = classifyCoils(
        ['PUMP', 'VAN_1', 'VAN_7', 'van_xa', 'COIL_OUTPUT_VAN_CHIA1', 'time_van_1x', 'caravan_1'].map((key) => ({ key }))
    );
    expect(pumpCoils.map((c) => c.key)).toEqual(['PUMP']);
    expect(valveCoils.map((c) => c.key)).toEqual(['VAN_1', 'VAN_7']);
    expect(otherCoils.map((c) => c.key)).toEqual(['van_xa', 'COIL_OUTPUT_VAN_CHIA1', 'time_van_1x', 'caravan_1']);
});
