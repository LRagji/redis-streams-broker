const assert = require('assert');
const utils = require('./test-utils');
const clients = require('./clients');
const { StreamChannelBroker: targetType, createNodeRedisAdapter, isNodeRedisClient } = require('../index');

const channelName = "Channel1";
const maxtimeout = 3000;

for (const clientDef of clients) {
    describe(`RedisStreamsBroker Component Tests (${clientDef.name})`, function () {
        let redisClient;
        let target = null;

        this.beforeAll(async function () {
            redisClient = await clientDef.create();
            target = new targetType(redisClient, channelName);
        });
        this.afterAll(async function () {
            await target.destroy();
            await clientDef.quit(redisClient);
        });
        this.beforeEach(async function () {
            //Clean all keys
            await clientDef.flushall(redisClient);
        });

        it('Should be able to publish, subscribe and acknowledge messages on a channel.', async function () {

            let actualTrap = [];
            const consumerName = "Consumer1";
            let expected = {
                string: "hello world!"
            };

            //RUN
            let consumerGroup = await target.joinConsumerGroup("MyGroup");
            assert.notDeepEqual(consumerGroup, undefined, "Consumer group cannot be null.");
            const subscription = await consumerGroup.subscribe(consumerName, (payload) => actualTrap.push(payload));
            const payloadId = await target.publish(expected);

            await utils.KillTime(maxtimeout);

            //VERIFY
            assert.notDeepEqual(subscription, undefined, "Incorrect subscription handle.");
            assert.deepEqual(actualTrap.length, 1, "Only one payload should be present.");
            assert.deepEqual(actualTrap[0].length, 1, "Only one sample should be present.");
            assert.deepEqual(actualTrap[0].length, 1, "Only one payload should be present");
            assert.deepEqual(actualTrap[0][0].id, payloadId, "Payload id cannot be different.");
            assert.deepEqual(actualTrap[0][0].channel, channelName, "Channel name cannot be different.");
            assert.deepEqual(actualTrap[0][0].payload, expected, "Payload is different than what was send.");

            //Validate Pending
            let summary = await consumerGroup.pendingSummary();
            assert.deepEqual(summary.total, 1, "Only one message should be pending.");
            assert.deepEqual(summary.consumerStats[consumerName], 1, "Only one message should be pending for Consumer1.");

            //Acknowledge Message
            const ackResult = await actualTrap[0][0].markAsRead();
            assert.deepEqual(ackResult, true, "Failed to acknowledge message.");

            //Re-Validate Pending
            summary = await consumerGroup.pendingSummary();
            assert.deepEqual(summary.total, 0, "No messages should be pending.");
            assert.deepEqual(summary.consumerStats, {}, "Consumer stats should be empty.");

            //Unsubscribe
            const result = consumerGroup.unsubscribe(subscription);
            assert.deepEqual(result, true, "Failed to unsubscribe.");

            //Check Memory Usage
            let memoryFinal = await target.memoryFootprint();
            assert.deepEqual(memoryFinal > 0, true, "Memory cannot be zero");

        }).timeout(maxtimeout * 2);

        it('Should broadcast payloads to all groups.', async function () {

            let actualTrapGroup1 = [];
            let actualTrapGroup2 = [];
            let expected = {
                string: "hello world!"
            };

            //Create Group1
            let consumerGroup1 = await target.joinConsumerGroup("MyGroup1");
            assert.notDeepEqual(consumerGroup1, undefined, "Consumer group cannot be null.");
            const subscription1 = await consumerGroup1.subscribe("Consumer1", (payload) => actualTrapGroup1.push(payload));

            //Create Group2
            let consumerGroup2 = await target.joinConsumerGroup("MyGroup2");
            assert.notDeepEqual(consumerGroup2, undefined, "Consumer group cannot be null.");
            const subscription2 = await consumerGroup2.subscribe("Consumer1", (payload) => actualTrapGroup2.push(payload));

            //Publish data
            const payloadId = await target.publish(expected);

            //Wait for Process
            await utils.KillTime(maxtimeout);

            //VERIFY
            assert.notDeepEqual(payloadId, undefined, "Payload Id should not be empty.");

            assert.deepEqual(actualTrapGroup1.length, 1, "Only one payload should be present, consumer group 1");
            assert.deepEqual(actualTrapGroup1[0].length, 1, "Only one sample should be present, consumer group 1");
            assert.deepEqual(actualTrapGroup1[0][0].id, payloadId, "Payload id cannot be different, consumer group 1");
            assert.deepEqual(actualTrapGroup1[0][0].channel, channelName, "Channel name cannot be different, consumer group 1");
            assert.deepEqual(actualTrapGroup1[0][0].payload, expected, "Payload is different than what was send, consumer group 1");
            const group1Unsubscribe = consumerGroup1.unsubscribe(subscription1);
            assert.deepEqual(group1Unsubscribe, true, "Failed to unsubscribe, Group1");

            assert.deepEqual(actualTrapGroup2.length, 1, "Only one payload should be present, consumer group 2");
            assert.deepEqual(actualTrapGroup2[0].length, 1, "Only one sample should be present, consumer group 2");
            assert.deepEqual(actualTrapGroup2[0][0].id, payloadId, "Payload id cannot be different, consumer group 2");
            assert.deepEqual(actualTrapGroup2[0][0].channel, channelName, "Channel name cannot be different, consumer group 2");
            assert.deepEqual(actualTrapGroup2[0][0].payload, expected, "Payload is different than what was send, consumer group 2");
            const group2Unsubscribe = consumerGroup2.unsubscribe(subscription2);
            assert.deepEqual(group2Unsubscribe, true, "Failed to unsubscribe, Group2");

        }).timeout(maxtimeout * 2);

        it('Should send payload to only one consumer in single group.', async function () {

            let actualTrapConsumer1 = [];
            let actualTrapConsumer2 = [];
            let expected = {
                string: "hello world!"
            };

            //RUN
            let consumerGroup = await target.joinConsumerGroup("MyGroup");
            assert.notDeepEqual(consumerGroup, undefined, "Consumer group cannot be null.");
            const subscription1 = await consumerGroup.subscribe("Consumer1", (payload) => actualTrapConsumer1.push(payload));
            const subscription2 = await consumerGroup.subscribe("Consumer2", (payload) => actualTrapConsumer2.push(payload));
            const payloadId = await target.publish(expected);

            await utils.KillTime(maxtimeout);

            //VERIFY
            assert.notDeepEqual(subscription1, undefined, "Incorrect subscription handle, for consumer 1");
            assert.notDeepEqual(subscription2, undefined, "Incorrect subscription handle, for consumer 2");
            assert.deepEqual(actualTrapConsumer1.length + actualTrapConsumer2.length, 1, "Only one payload should be present for only one consumer");
            const actual = actualTrapConsumer1.length > 0 ? actualTrapConsumer1[0] : actualTrapConsumer2[0];
            assert.deepEqual(actual.length, 1, "Only one sample should be present.");
            assert.deepEqual(actual.length, 1, "Only one payload should be present");
            assert.deepEqual(actual[0].id, payloadId, "Payload id cannot be different.");
            assert.deepEqual(actual[0].channel, channelName, "Channel name cannot be different.");
            assert.deepEqual(actual[0].payload, expected, "Payload is different than what was send.");

            const consumer1Sub = consumerGroup.unsubscribe(subscription1);
            assert.deepEqual(consumer1Sub, true, "Failed to unsubscribe, for consumer 1");
            const consumer2Sub = consumerGroup.unsubscribe(subscription2);
            assert.deepEqual(consumer2Sub, true, "Failed to unsubscribe, for consumer 2");

        }).timeout(maxtimeout * 2);

        it.skip('Should send only 2 payloads per consumer in single group, when multiple published messages are available.', async function () {

            let actualTrapConsumer1 = [];
            let actualTrapConsumer2 = [];
            let expected1 = {
                string: "hello world!",
                id: "1"
            };
            let expected2 = {
                string: "hello world!",
                id: "2"
            };
            let expected3 = {
                string: "hello world!",
                id: "3"
            };
            let expected4 = {
                string: "hello world!",
                id: "4"
            };

            //RUN
            let consumerGroup = await target.joinConsumerGroup("MyGroup");
            assert.notDeepEqual(consumerGroup, undefined, "Consumer group cannot be null.");
            const subscription1 = await consumerGroup.subscribe("Consumer1", (payload) => actualTrapConsumer1.push(payload));
            const subscription2 = await consumerGroup.subscribe("Consumer2", (payload) => actualTrapConsumer2.push(payload));
            const publishMap = new Map();
            publishMap.set(await target.publish(expected1), expected1);
            publishMap.set(await target.publish(expected2), expected2);
            publishMap.set(await target.publish(expected3), expected3);
            publishMap.set(await target.publish(expected4), expected4);

            await utils.KillTime(maxtimeout);

            //VERIFY
            assert.notDeepEqual(subscription1, undefined, "Incorrect subscription handle, for consumer 1");
            assert.notDeepEqual(subscription2, undefined, "Incorrect subscription handle, for consumer 2");
            assert.deepEqual(actualTrapConsumer1.length, 1, "Only one payload should be present for consumer1");
            assert.deepEqual(actualTrapConsumer2.length, 1, "Only one payload should be present for consumer2");
            assert.deepEqual(actualTrapConsumer1[0].length, 2, "Only 2 samples should be present for consumer 1");
            assert.deepEqual(actualTrapConsumer2[0].length, 2, "Only 2 samples should be present for consumer 2");

            let expected = publishMap.get(actualTrapConsumer1[0][0].id);
            assert.notDeepEqual(expected, undefined, "Expected cannot be null for consumer 1 sample 1.");
            assert.deepEqual(actualTrapConsumer1[0][0].channel, channelName, "Channel name cannot be different for consumer 1 sample 1.");
            assert.deepEqual(actualTrapConsumer1[0][0].payload, expected, "Payload is different than what was sent for consumer 1 sample 1.");

            expected = publishMap.get(actualTrapConsumer1[0][1].id);
            assert.notDeepEqual(expected, undefined, "Expected cannot be null for consumer 1 sample 2.");
            assert.deepEqual(actualTrapConsumer1[0][1].channel, channelName, "Channel name cannot be different for consumer 1 sample 2.");
            assert.deepEqual(actualTrapConsumer1[0][1].payload, expected, "Payload is different than what was sent for consumer 1 sample 2.");

            expected = publishMap.get(actualTrapConsumer2[0][0].id);
            assert.notDeepEqual(expected, undefined, "Expected cannot be null for consumer 2 sample 1.");
            assert.deepEqual(actualTrapConsumer2[0][0].channel, channelName, "Channel name cannot be different for consumer 2 sample 1.");
            assert.deepEqual(actualTrapConsumer2[0][0].payload, expected, "Payload is different than what was sent for consumer 2 sample 1.");

            expected = publishMap.get(actualTrapConsumer2[0][1].id);
            assert.notDeepEqual(expected, undefined, "Expected cannot be null for consumer 1 sample 2.");
            assert.deepEqual(actualTrapConsumer2[0][1].channel, channelName, "Channel name cannot be different for consumer 2 sample 2.");
            assert.deepEqual(actualTrapConsumer2[0][1].payload, expected, "Payload is different than what was sent for consumer 2 sample 2.");

            const consumer1Sub = consumerGroup.unsubscribe(subscription1);
            assert.deepEqual(consumer1Sub, true, "Failed to unsubscribe, for consumer 1");
            const consumer2Sub = consumerGroup.unsubscribe(subscription2);
            assert.deepEqual(consumer2Sub, true, "Failed to unsubscribe, for consumer 2");

        }).timeout(maxtimeout * 2);

        it('Should join group when stream already exists.', async function () {

            //RUN
            let consumerGroup = await target.joinConsumerGroup("MyGroup");
            let consumerGroup2 = await target.joinConsumerGroup("MyGroup2");

            //VERIFY
            assert.notDeepEqual(consumerGroup, undefined, "Consumer group cannot be null.");
            assert.notDeepEqual(consumerGroup2, undefined, "Consumer group cannot be null.");

        }).timeout(maxtimeout * 2);

        it('Should not error when same group is requested to create.', async function () {

            //RUN
            let consumerGroup = await target.joinConsumerGroup("MyGroup");
            let consumerGroup2 = await target.joinConsumerGroup("MyGroup");

            //VERIFY
            assert.notDeepEqual(consumerGroup, undefined, "Consumer group cannot be null.");
            assert.notDeepEqual(consumerGroup2, undefined, "Consumer group cannot be null.");

        }).timeout(maxtimeout * 2);

        it('Should publish through the Lua script and fail once the stream limit is reached.', async function () {

            const payloadId = await target.publish({ string: "first" }, 1, true);

            assert.notDeepEqual(payloadId, undefined, "Payload Id should not be empty.");
            await assert.rejects(() => target.publish({ string: "second" }, 1, true), /Maximum length exceeded/);

        }).timeout(maxtimeout * 2);

        it('Should neither re-deliver nor claim unacknowledged messages when pendingRecovery is not enabled.', async function () {

            const consumerGroup = await target.joinConsumerGroup("MyGroup");
            const crashedTrap = [];
            const crashedHandle = await consumerGroup.subscribe("Crashed", async (payloads) => { crashedTrap.push(...payloads.map((p) => p.id)); }, 100, 10);
            const payloadId = await target.publish({ string: "hello world!" });
            await utils.KillTime(500);
            consumerGroup.unsubscribe(crashedHandle);

            const survivorTrap = [];
            const survivorHandle = await consumerGroup.subscribe("Survivor", async (payloads) => { survivorTrap.push(...payloads.map((p) => p.id)); }, 100, 10, undefined, false, 0);
            await utils.KillTime(1000);
            consumerGroup.unsubscribe(survivorHandle);

            assert.deepEqual(crashedTrap, [payloadId], "Unacknowledged message must be delivered only once.");
            assert.deepEqual(survivorTrap, [], "Idle messages must not be claimed.");
            const summary = await consumerGroup.pendingSummary();
            assert.equal(summary.consumerStats.Crashed, 1, "Message must stay pending for the original consumer.");

        }).timeout(maxtimeout * 2);

        it('Should re-deliver own pending messages first and claim idle ones when pendingRecovery is enabled.', async function () {

            const recoveringBroker = new targetType(redisClient, channelName, { pendingRecovery: true });
            try {
                const consumerGroup = await recoveringBroker.joinConsumerGroup("MyGroup");
                const crashedTrap = [];
                const crashedHandle = await consumerGroup.subscribe("Crashed", async (payloads) => { crashedTrap.push(...payloads.map((p) => p.id)); }, 100, 10);
                const payloadId = await recoveringBroker.publish({ string: "hello world!" });
                await utils.KillTime(500);
                consumerGroup.unsubscribe(crashedHandle);
                await utils.KillTime(100);

                // idleTime (7th argument) overrides the 300000 ms default and must survive every poll.
                const survivorTrap = [];
                const survivorHandle = await consumerGroup.subscribe("Survivor", async (payloads) => {
                    for (const payload of payloads) {
                        survivorTrap.push(payload.id);
                        await payload.markAsRead();
                    }
                }, 100, 10, undefined, false, 300);
                await utils.KillTime(1500);
                consumerGroup.unsubscribe(survivorHandle);

                assert.ok(crashedTrap.length > 1, "Own pending message must be re-delivered until acknowledged.");
                assert.ok(crashedTrap.every((id) => id === payloadId), "Only the pending message must be re-delivered.");
                assert.deepEqual(survivorTrap, [payloadId], "Idle message must be claimed and delivered once.");
                const summary = await consumerGroup.pendingSummary();
                assert.equal(summary.total, 0, "No messages should be pending.");
                assert.ok(recoveringBroker.version, "Redis server version must be detected.");
            }
            finally {
                await recoveringBroker.destroy();
            }

        }).timeout(maxtimeout * 2);

        it('Should propagate unexpected errors when joining a consumer group.', async function () {

            await clientDef.set(redisClient, channelName, "not-a-stream");

            await assert.rejects(() => target.joinConsumerGroup("MyGroup"), /WRONGTYPE/);

        }).timeout(maxtimeout * 2);

        it('Should stop every subscription on destroy, be idempotent and keep the client open.', async function () {

            const broker = new targetType(redisClient, channelName);
            const consumerGroup = await broker.joinConsumerGroup("MyGroup");
            const trap = [];
            await consumerGroup.subscribe("Consumer1", async (payloads) => { trap.push(...payloads); }, 100);
            await consumerGroup.subscribe("Consumer2", async (payloads) => { trap.push(...payloads); }, 100);
            await utils.KillTime(300);

            assert.equal(await broker.destroy(), true, "Destroy should succeed.");
            assert.equal(await broker.destroy(), true, "Second destroy should be a no-op.");
            await utils.KillTime(300);
            await target.publish({ string: "after destroy" });
            await utils.KillTime(500);

            assert.equal(broker._activeSubscriptions.size, 0, "No subscription may remain active.");
            assert.deepEqual(trap, [], "Destroyed broker must not consume messages.");
            assert.equal(await clientDef.ping(redisClient), "PONG", "Caller-owned client must stay open.");

        }).timeout(maxtimeout * 2);

        if (clientDef.nodeRedis) {
            it('Should wrap node-redis clients once, without adding error listeners.', async function () {

                const errorListeners = redisClient.listenerCount('error');
                const readyListeners = redisClient.listenerCount('ready');
                const brokers = [new targetType(redisClient, "A"), new targetType(redisClient, "B")];
                const customAdapter = createNodeRedisAdapter(redisClient, { onRetry: () => { } });
                const customBroker = new targetType(customAdapter, "C");

                assert.equal(isNodeRedisClient(redisClient), true);
                assert.strictEqual(brokers[0]._redisClient, brokers[1]._redisClient, "Brokers sharing a client must share the adapter.");
                assert.strictEqual(customBroker._redisClient, customAdapter, "An explicit adapter must be used as-is.");
                assert.equal(redisClient.listenerCount('error'), errorListeners, "No error listener may be attached.");
                assert.equal(redisClient.listenerCount('ready'), readyListeners + 1, "Only the explicit adapter adds a ready listener.");
                await Promise.all([...brokers, customBroker].map((broker) => broker.destroy()));

            }).timeout(maxtimeout * 2);

            it('Should fall back to EVAL when the server lost the Lua script cache.', async function () {

                await redisClient.sendCommand(['SCRIPT', 'FLUSH']);

                const payloadId = await target.publish({ string: "after flush" }, 10, true);

                assert.notDeepEqual(payloadId, undefined, "Payload Id should not be empty.");

            }).timeout(maxtimeout * 2);
        }
        else {
            it('Should pass ioredis clients to the broker unchanged.', async function () {

                assert.equal(isNodeRedisClient(redisClient), false);
                assert.strictEqual(target._redisClient, redisClient);

            });
        }
    });
}