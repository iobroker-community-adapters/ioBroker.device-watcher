'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');

// Load the actual adapter with an inert core and collect scheduled jobs instead of starting them.
function createAdapter(jobs) {
    class Adapter extends EventEmitter {
        constructor(options) {
            super();
            this.config = options.config;
            this.log = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
        }
    }
    const mocks = {
        '@iobroker/adapter-core': { Adapter },
        'node-schedule': { scheduleJob: (_cron, job) => jobs.push(job) },
    };
    const filename = path.join(__dirname, 'main.js');
    const realRequire = createRequire(filename);
    const sandbox = {
        module: { exports: {} },
        require: id => mocks[id] ?? realRequire(id),
        Date,
    };
    new vm.Script(fs.readFileSync(filename, 'utf8'), { filename }).runInNewContext(sandbox);
    return sandbox.module.exports({
        config: {
            userSelectedLanguage: 'de',
            checkFailedInstancesMonday: true,
            checkSendInstanceFailedTime: '10:00',
            checkInstanceDeactivatedMonday: true,
            checkSendInstanceDeactivatedTime: '10:00',
        },
    });
}

describe('Scheduled instance notifications with a non-English language', () => {
    let adapter;
    let jobs;

    beforeEach(async () => {
        jobs = [];
        adapter = createAdapter(jobs);
        adapter.setStateAsync = sinon.stub().resolves();
        adapter.sendNotification = sinon.stub().resolves();
        adapter.blacklistInstancesNotify = ['plex.0', 'plex.1'];

        adapter.listInstanceRaw.set('cloud.0', { Adapter: 'Cloud', isAlive: true, isHealthy: false, status: 'Fehler' });
        adapter.listInstanceRaw.set('plex.0', { Adapter: 'Plex', isAlive: true, isHealthy: false, status: 'Fehler' });
        adapter.listInstanceRaw.set('hue.0', { Adapter: 'Hue', isAlive: false, isHealthy: false, status: 'Aus' });
        adapter.listInstanceRaw.set('plex.1', { Adapter: 'Plex', isAlive: false, isHealthy: false, status: 'Aus' });
        await adapter.createInstanceList();
    });

    async function sentMessage(type) {
        await adapter.sendScheduleNotifications(type);
        await jobs[0]();
        sinon.assert.calledOnce(adapter.sendNotification);
        return adapter.sendNotification.firstCall.args[0];
    }

    it('names error instances and skips blacklisted ones', async () => {
        const message = await sentMessage('errorInstance');
        expect(message.split('\n').slice(1)).to.deep.equal(['cloud.0: Fehler']);
    });

    it('names deactivated instances and skips blacklisted ones', async () => {
        const message = await sentMessage('deactivatedInstance');
        expect(message.split('\n').slice(1)).to.deep.equal(['hue.0']);
    });
});
