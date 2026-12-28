'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const adapterArray = require('./lib/adapterArray');
const crud = require('./lib/crud');

const STATION = 'netatmo.0.5a1b2c3d4e5f.70-ee-50-00-00-01';
const MODULE = `${STATION}.02-00-00-00-00-01`;

// Datapoints of a station (WiFi), an outdoor module (radio, battery) and a Home Coach (WiFi) by netatmo version
const VERSIONS = {
    '3.x': {
        time: 'LastUpdate',
        wifi: 'WifiStatus',
        rf: 'RfStatus',
        battery: 'BatteryStatus',
        coach: 'netatmo.0.AirQuality.70-ee-50-00-00-02',
        coachWifi: 'wifi_status',
    },
    '4.x': {
        time: 'LastUpdate',
        wifi: 'info.wifi_status',
        rf: 'info.rf_status',
        battery: 'info.battery',
        coach: 'netatmo.0.AirQuality.70-ee-50-00-00-02',
        coachWifi: 'info.wifi_status',
    },
    '5.x': {
        time: 'lastUpdate',
        wifi: 'info.wifiStatus',
        rf: 'info.rfStatus',
        battery: 'info.battery',
        coach: 'netatmo.0.airQuality.70-ee-50-00-00-02',
        coachWifi: 'info.wifiStatus',
    },
};

// Load the actual adapter with an inert core and an in-memory state database.
function createAdapter(states, tableBlacklist = []) {
    class Adapter extends EventEmitter {
        constructor(options) {
            super();
            this.config = options.config;
            this.log = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
        }
        async getForeignStatesAsync(pattern) {
            const regex = new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/\*/g, '.*')}$`);
            return Object.fromEntries(Object.entries(states).filter(([id]) => regex.test(id)));
        }
        async getForeignStateAsync(id) {
            return states[id] || null;
        }
        async getForeignObjectAsync(id) {
            return { common: { name: id === STATION ? 'Living room' : 'Outdoor' } };
        }
        subscribeForeignStates() {}
        subscribeForeignObjects() {}
        unsubscribeForeignStates() {}
        unsubscribeForeignObjects() {}
    }
    const filename = path.join(__dirname, 'main.js');
    const realRequire = createRequire(filename);
    const sandbox = {
        module: { exports: {} },
        require: id => (id === '@iobroker/adapter-core' ? { Adapter } : realRequire(id)),
        Date,
    };
    new vm.Script(fs.readFileSync(filename, 'utf8'), { filename }).runInNewContext(sandbox);
    const adapter = sandbox.module.exports({
        config: {
            userSelectedLanguage: 'en',
            minWarnBatterie: 20,
            tableBlacklist,
            tableBlacklistInstances: [],
            tableDevices: [{ adapterKey: 'netatmoDevices', maxSecondDevicesOffline: 1800 }],
        },
    });
    adapter.selAdapter = [adapterArray.netatmo];
    return adapter;
}

function createStates(names, age = 60) {
    const ts = Date.now() - age * 1000;
    return Object.fromEntries(
        Object.entries({
            'netatmo.0.info.connection': true,
            [`${STATION}.${names.time}`]: ts,
            [`${STATION}.${names.wifi}`]: 'good',
            [`${MODULE}.${names.time}`]: ts,
            [`${MODULE}.${names.rf}`]: 'average',
            [`${MODULE}.${names.battery}`]: 64,
            [`${names.coach}.${names.time}`]: ts,
            [`${names.coach}.${names.coachWifi}`]: 'good',
        }).map(([id, val]) => [id, { val, ts, lc: ts }]),
    );
}

describe('Netatmo datapoints of all adapter versions', () => {
    for (const [version, names] of Object.entries(VERSIONS)) {
        describe(`netatmo ${version}`, () => {
            it('finds station, module and Home Coach with signal, battery and last contact', async () => {
                const adapter = createAdapter(createStates(names));
                await crud.createData(adapter, 0);
                sinon.assert.notCalled(adapter.log.error);

                expect([...adapter.listAllDevicesRaw.keys()]).to.have.members([STATION, MODULE, names.coach]);

                const station = adapter.listAllDevicesRaw.get(STATION);
                expect(station.Device).to.equal('Living room');
                expect(station.SignalStrength).to.equal('good');
                expect(station.isBatteryDevice).to.equal(false);
                expect(station.timeSelector).to.equal(`${STATION}.${names.time}`);
                expect(station.Status).to.equal('Online');

                const module = adapter.listAllDevicesRaw.get(MODULE);
                expect(module.SignalStrength).to.equal('average');
                expect(module.SignalStrengthDP).to.equal(`${MODULE}.${names.rf}`);
                expect(module.Battery).to.equal('64%');
                expect(module.batteryDP).to.equal(`${MODULE}.${names.battery}`);
                expect(module.LowBat).to.equal(false);
                expect(module.Status).to.equal('Online');

                const coach = adapter.listAllDevicesRaw.get(names.coach);
                expect(coach.SignalStrength).to.equal('good');
                expect(coach.Status).to.equal('Online');
            });

            it('reports a device without recent data as offline', async () => {
                const adapter = createAdapter(createStates(names, 7200));
                await crud.createData(adapter, 0);
                expect(adapter.listAllDevicesRaw.get(MODULE).Status).to.equal('Offline');
            });

            it('updates battery and signal on state changes', async () => {
                const adapter = createAdapter(createStates(names));
                await crud.createData(adapter, 0);

                expect(await adapter.renewDeviceData(`${MODULE}.${names.battery}`, { val: 10 })).to.equal(true);
                await adapter.renewDeviceData(`${MODULE}.${names.rf}`, { val: 'bad' });

                const module = adapter.listAllDevicesRaw.get(MODULE);
                expect(module.Battery).to.equal('10%');
                expect(module.LowBat).to.equal(true);
                expect(module.SignalStrength).to.equal('bad');
            });

            it('still ignores devices that were put on the blacklist with netatmo < 5', async () => {
                const tableBlacklist = [MODULE, VERSIONS['3.x'].coach].map(device => ({
                    devices: JSON.stringify({ deviceName: 'Name', adapter: 'Netatmo', path: `${device}.LastUpdate` }),
                    checkIgnorLists: true,
                    checkIgnorAdapterLists: true,
                    checkIgnorNotify: true,
                }));
                const adapter = createAdapter(createStates(names), tableBlacklist);
                await crud.createBlacklist(adapter);
                await crud.createData(adapter, 0);

                for (const list of [adapter.blacklistLists, adapter.blacklistAdapterLists, adapter.blacklistNotify]) {
                    expect(list).to.include(adapter.listAllDevicesRaw.get(MODULE).Path);
                    expect(list).to.include(adapter.listAllDevicesRaw.get(names.coach).Path);
                    expect(list).to.not.include(adapter.listAllDevicesRaw.get(STATION).Path);
                }
            });
        });
    }

    // [left over from, in use]
    for (const [oldVersion, version] of [
        ['3.x', '5.x'],
        ['4.x', '5.x'],
        ['5.x', '4.x'],
        ['5.x', '3.x'],
    ]) {
        it(`uses the datapoints of ${version} if those of ${oldVersion} are left over`, async () => {
            const names = VERSIONS[version];
            const adapter = createAdapter({ ...createStates(VERSIONS[oldVersion], 7200), ...createStates(names) });
            await crud.createData(adapter, 0);

            const station = adapter.listAllDevicesRaw.get(STATION);
            expect(station.Status).to.equal('Online');
            expect(station.SignalStrengthDP).to.equal(`${STATION}.${names.wifi}`);

            const module = adapter.listAllDevicesRaw.get(MODULE);
            expect(module.Path).to.equal(`${MODULE}.${names.time}`);
            expect(module.timeSelector).to.equal(`${MODULE}.${names.time}`);
            expect(module.Status).to.equal('Online');
            expect(module.SignalStrengthDP).to.equal(`${MODULE}.${names.rf}`);
            expect(module.batteryDP).to.equal(`${MODULE}.${names.battery}`);
        });
    }

    it('searches the devices again if netatmo is updated to 5.x while the adapter is running', async () => {
        const states = createStates(VERSIONS['4.x']);
        const adapter = createAdapter(states);
        adapter.main = sinon.spy(() => crud.createData(adapter, 0));
        await adapter.main();

        const oldIds = Object.keys(states).filter(id => id.endsWith('.LastUpdate'));
        for (const id of Object.keys(states)) {
            delete states[id];
        }
        Object.assign(states, createStates(VERSIONS['5.x']));
        for (const id of oldIds) {
            await adapter.onObjectChange(id, null);
        }
        sinon.assert.notCalled(adapter.log.error);

        const devices = [...adapter.listAllDevicesRaw.values()];
        expect([...adapter.listAllDevicesRaw.keys()]).to.have.members([STATION, MODULE, VERSIONS['5.x'].coach]);
        expect(devices.every(device => device.timeSelector.endsWith('.lastUpdate'))).to.equal(true);
    });
});
