const assert = require('assert');
const { EventEmitter } = require('events');
const { createNodeRedisAdapter, isNodeRedisClient, StreamChannelBroker } = require('../index');

class SocketClosedUnexpectedlyError extends Error {
    constructor() {
        super('Socket closed unexpectedly');
    }
}

function fakeStandalone(sendCommand, options = {}) {
    const client = new EventEmitter();
    client.options = options;
    client.sendCommand = sendCommand;
    return client;
}

function fakeCluster(sendCommand, addCommandArity) {
    const cluster = fakeStandalone(sendCommand);
    const masters = [{ id: 'm1' }, { id: 'm2' }];
    cluster.loaded = [];
    cluster.queued = [];
    cluster.masters = masters;
    cluster.nodeClient = async (master) => ({ sendCommand: async (args) => { cluster.loaded.push([master.id, ...args]); return 'sha'; } });
    cluster.multi = (firstKey) => {
        const transaction = {
            exec: async () => cluster.queued.map(() => 1),
            addCommand: addCommandArity === 4
                ? function (key, isReadonly, args, transformReply) { cluster.queued.push({ key, isReadonly, args }); }
                : function (key, args, transformReply) { cluster.queued.push({ key, args }); },
        };
        cluster.multiKey = firstKey;
        return transaction;
    };
    return cluster;
}

describe('node-redis adapter', function () {

    it('Should only detect node-redis v4+ clients.', function () {
        assert.equal(isNodeRedisClient(fakeStandalone(async () => 'OK')), true);
        assert.equal(isNodeRedisClient({ sendCommand() { }, send_command() { }, xreadgroup() { } }), false, "ioredis");
        assert.equal(isNodeRedisClient(createNodeRedisAdapter(fakeStandalone(async () => 'OK'))), false, "adapter");
    });

    it('Should normalize RESP3 XREADGROUP map replies to the RESP2 shape.', async function () {
        const entries = [['1-0', ['k', 'v']]];
        const replies = [{ s: entries }, new Map([['s', entries]]), [['s', entries]], null];
        const adapter = createNodeRedisAdapter(fakeStandalone(async () => replies.shift()));

        for (let index = 0; index < 3; index++) {
            assert.deepEqual(await adapter.xreadgroup('GROUP', 'g', 'c', 'STREAMS', 's', '>'), [['s', entries]]);
        }
        assert.equal(await adapter.xreadgroup('GROUP', 'g', 'c', 'STREAMS', 's', '>'), null);
    });

    it('Should retry reads after a dropped socket but never re-send XADD.', async function () {
        const calls = [];
        const retries = [];
        const client = fakeStandalone(async (args) => {
            calls.push(args[0]);
            if (calls.length === 1 || args[0] === 'XADD') {
                throw new SocketClosedUnexpectedlyError();
            }
            return null;
        });
        const adapter = createNodeRedisAdapter(client, { onRetry: (details) => { retries.push(details.command); throw new Error('hook failure is ignored'); } });

        assert.equal(await adapter.xreadgroup('GROUP', 'g', 'c', 'STREAMS', 's', '>'), null);
        await assert.rejects(() => adapter.xadd('s', '*', 'k', 'v'), /Socket closed unexpectedly/);
        assert.deepEqual(calls, ['XREADGROUP', 'XREADGROUP', 'XADD']);
        assert.deepEqual(retries, ['XREADGROUP']);
    });

    it('Should return ioredis-style [err, reply] tuples from multi().exec(), including failed commands.', async function () {
        const client = fakeStandalone(async () => 'OK');
        const replyError = new Error('ERR boom');
        client.multi = () => ({
            addCommand() { },
            exec: async () => { const err = new Error('1 commands failed'); err.replies = [1, replyError]; err.errorIndexes = [1]; throw err; },
        });

        const result = await createNodeRedisAdapter(client).multi().xack('s', 'g', '1-0').xdel('s', '1-0').exec();

        assert.deepEqual(result, [[null, 1], [replyError, null]]);
    });

    for (const arity of [3, 4]) {
        it(`Should route cluster commands by stream key (multi addCommand arity ${arity}).`, async function () {
            const sent = [];
            const cluster = fakeCluster(async (firstKey, isReadonly, args) => { sent.push({ firstKey, isReadonly, args }); return 'OK'; }, arity);
            const adapter = createNodeRedisAdapter(cluster);

            await adapter.xreadgroup('GROUP', 'g', 'c', 'BLOCK', 10, 'STREAMS', 'stream-key', '>');
            await adapter.xpending('stream-key', 'g');
            await adapter.multi().xack('stream-key', 'g', '1-0').xdel('stream-key', '1-0').exec();
            await new Promise((resolve) => adapter.send_command('script', ['load', 'return 1'], resolve));

            assert.deepEqual(sent.map((s) => [s.firstKey, s.isReadonly]), [['stream-key', false], ['stream-key', true]]);
            assert.equal(cluster.multiKey, 'stream-key');
            assert.deepEqual(cluster.queued.map((q) => q.key), ['stream-key', 'stream-key']);
            assert.deepEqual(cluster.queued.map((q) => q.args[0]), ['XACK', 'XDEL']);
            assert.deepEqual(cluster.loaded.map((l) => l[0]), ['m1', 'm2'], "Scripts must load on every master.");
        });
    }

    it('Should map connect listeners to a single ready listener and ignore error listeners.', function () {
        const client = fakeStandalone(async () => 'OK');
        const adapter = createNodeRedisAdapter(client);
        let connects = 0;

        adapter.on('connect', () => connects++).on('connect', () => connects++).on('error', () => { });
        client.emit('ready');

        assert.equal(client.listenerCount('ready'), 1);
        assert.equal(client.listenerCount('error'), 0);
        assert.equal(connects, 2);
    });
});

describe('StreamChannelBroker pending recovery version gate', function () {

    async function claimsFor(version) {
        const commands = [];
        const client = fakeStandalone(async (args) => {
            commands.push(args[0]);
            if (args[0] === 'INFO') {
                return `# Server\r\nredis_version:${version}\r\n`;
            }
            if (args[0] === 'XREADGROUP') {
                return args[args.length - 1] === '0' ? [['s', []]] : null;
            }
            return 'OK';
        });
        const broker = new StreamChannelBroker(client, 's', { pendingRecovery: true });
        await broker._pollWithPendingRecovery('g', 'c', async () => 1, 10, 1);
        await broker.destroy();
        return commands.includes('XAUTOCLAIM');
    }

    it('Should compare versions numerically (6.10 is newer than 6.2).', async function () {
        assert.equal(await claimsFor('6.10.0'), true);
        assert.equal(await claimsFor('7.4.1'), true);
        assert.equal(await claimsFor('6.0.16'), false);
    });

    it('Should reject an invalid pendingRecovery.minIdleTime.', function () {
        assert.throws(() => new StreamChannelBroker(fakeStandalone(async () => 'OK'), 's', { pendingRecovery: { minIdleTime: -1 } }), /minIdleTime/);
    });
});
