'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');

// Load the actual adapter with an inert core, without opening controller connections.
function createAdapter() {
    class Adapter extends EventEmitter {
        constructor(options) {
            super();
            this.config = options.config;
            this.log = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
        }
    }
    const filename = path.join(__dirname, 'main.js');
    const realRequire = createRequire(filename);
    const sandbox = {
        module: { exports: {} },
        require: id => id === '@iobroker/adapter-core' ? { Adapter } : realRequire(id),
        Date,
    };
    new vm.Script(fs.readFileSync(filename, 'utf8'), { filename }).runInNewContext(sandbox);
    return sandbox.module.exports({
        config: {
            userSelectedLanguage: 'en',
            minWarnBatterie: 35,
            checkSendBatteryMsg: true,
            tableDevices: [{ adapterKey: 'lupusecDevices', telegramSilent: false }],
        },
    });
}

// Lupusec reports battery_ok as low bat datapoint: 0 = empty, 1 = ok (#757)
describe('Lupusec battery state', () => {
    let adapter;

    beforeEach(() => {
        adapter = createAdapter();
    });

    afterEach(() => {
        sinon.assert.notCalled(adapter.log.error);
    });

    async function evaluate(lowBatState, adapterID) {
        const [battery, isBatteryDevice] = await adapter.getBatteryData(undefined, lowBatState, undefined, adapterID);
        const lowBat = await adapter.setLowbatIndicator(undefined, lowBatState, undefined, adapterID);
        return { battery, isBatteryDevice, lowBat };
    }

    it('treats battery_ok = 1 as ok', async () => {
        expect(await evaluate(1, 'lupusec')).to.deep.equal({ battery: 'ok', isBatteryDevice: true, lowBat: false });
    });

    it('treats battery_ok = 0 as low', async () => {
        expect(await evaluate(0, 'lupusec')).to.deep.equal({ battery: 'low', isBatteryDevice: true, lowBat: true });
    });

    it('keeps LowBat true as low for other adapters', async () => {
        expect(await evaluate(true, 'maxcube')).to.deep.equal({ battery: 'low', isBatteryDevice: true, lowBat: true });
    });

    it('notifies only when battery_ok changes to 0', async () => {
        const deviceID = 'lupusec.0.devices.RF:0044a5b0';
        adapter.sendStateNotifications = sinon.stub().resolves();
        adapter.listAllDevicesRaw.set(deviceID, {
            adapterID: 'lupusec',
            Path: deviceID,
            isBatteryDevice: true,
            LowBatDP: `${deviceID}.battery_ok`,
            LowBat: false,
        });

        await adapter.renewDeviceData(`${deviceID}.battery_ok`, { val: 1 });
        expect(adapter.listAllDevicesRaw.get(deviceID).LowBat).to.equal(false);
        sinon.assert.notCalled(adapter.sendStateNotifications);

        await adapter.renewDeviceData(`${deviceID}.battery_ok`, { val: 0 });
        expect(adapter.listAllDevicesRaw.get(deviceID)).to.include({ Battery: 'low', LowBat: true });
        sinon.assert.calledOnceWithExactly(adapter.sendStateNotifications, 'Devices', 'lowBatDevice', deviceID, false);
    });
});
