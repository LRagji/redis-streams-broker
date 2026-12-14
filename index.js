const _nonSecureId = require("nanoid/non-secure").nanoid;
const Scripto = require("redis-scripto2");
const path = require("path");
const { createNodeRedisAdapter, getSharedNodeRedisAdapter, isNodeRedisClient } = require("./nodeRedisAdapter");

const XAUTOCLAIM_MIN_REDIS_VERSION = '6.2.0';
const DEFAULT_RECOVERY_MIN_IDLE_TIME = 300000;
// Start id used by XAUTOCLAIM since 1.0.1; any real stream id is greater, so the whole PEL is scanned.
const XAUTOCLAIM_START_ID = "100";

function isScriptManager(value) {
    return !!value && typeof value.run === 'function' && typeof value.loadFromDir === 'function';
}

function resolvePendingRecovery(setting) {
    if (setting === true) {
        return { minIdleTime: DEFAULT_RECOVERY_MIN_IDLE_TIME };
    }
    if (setting && typeof setting === 'object' && setting.enabled !== false) {
        const minIdleTime = setting.minIdleTime === undefined ? DEFAULT_RECOVERY_MIN_IDLE_TIME : Number(setting.minIdleTime);
        if (!Number.isFinite(minIdleTime) || minIdleTime < 0) {
            throw new Error(`pendingRecovery.minIdleTime must be a non-negative number of milliseconds.`);
        }
        return { minIdleTime };
    }
    return null;
}

/**
 * Compares dotted numeric versions part by part ('6.10.0' >= '6.2.0'), ignoring suffixes.
 */
function isVersionAtLeast(version, minimum) {
    if (typeof version !== 'string' || !/^\d+/.test(version)) {
        return false;
    }
    const current = version.split('.').map((part) => parseInt(part, 10) || 0);
    const required = minimum.split('.').map((part) => parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(current.length, required.length); index++) {
        const difference = (current[index] || 0) - (required[index] || 0);
        if (difference !== 0) {
            return difference > 0;
        }
    }
    return true;
}

class StreamChannelBroker {

    /**
     * @param {*} redisClient ioredis client, node-redis v4+ client/cluster (wrapped automatically) or compatible client
     * @param {string} channelName stream key
     * @param {object} [scriptManagerOrOptions] legacy script manager instance, or broker options:
     *   { scriptManager, pendingRecovery: boolean | { enabled?: boolean, minIdleTime?: number } }
     * @param {object} [options] broker options when a script manager is passed as third argument
     */
    constructor(redisClient, channelName, scriptManagerOrOptions, options) {
        let brokerOptions = options || {};
        let scriptManager;
        if (isScriptManager(scriptManagerOrOptions)) {
            scriptManager = scriptManagerOrOptions;
        } else if (scriptManagerOrOptions) {
            brokerOptions = scriptManagerOrOptions;
            scriptManager = brokerOptions.scriptManager;
        }
        if (isNodeRedisClient(redisClient)) {
            redisClient = getSharedNodeRedisAdapter(redisClient);
        }
        this._scriptManager = scriptManager || new Scripto(redisClient);
        this._redisClient = redisClient;
        this._pendingRecovery = resolvePendingRecovery(brokerOptions.pendingRecovery);
        this._versionErrorReported = false;
        this.version = undefined;
        this._destroying = false;
        this._channelName = channelName;
        this._activeSubscriptions = new Map();
        this._destroyingCheckWrapper = this._destroyingCheckWrapper.bind(this);
        this.publish = this._destroyingCheckWrapper(this.publish.bind(this));
        this._subscribe = this._destroyingCheckWrapper(this._subscribe.bind(this));
        this.joinConsumerGroup = this._destroyingCheckWrapper(this.joinConsumerGroup.bind(this));
        this.memoryFootprint = this._destroyingCheckWrapper(this.memoryFootprint.bind(this));
        this.destroy = this.destroy.bind(this);
        this._clearSubscription = this._clearSubscription.bind(this);
        this._transformResponseToMessage = this._transformResponseToMessage.bind(this);
        this._acknowledgeMessage = this._destroyingCheckWrapper(this._acknowledgeMessage.bind(this));
        this._unsubscribe = this._destroyingCheckWrapper(this._unsubscribe.bind(this), false);
        this._groupPendingSummary = this._destroyingCheckWrapper(this._groupPendingSummary.bind(this), false);
        this._scriptManager.loadFromDir(path.join(__dirname, 'scripts'));
    }

    _destroyingCheckWrapper(fn, async = true) {

        if (async === true) {
            return async (...theArgs) => {
                if (this._destroying === true) {
                    throw new Error(`Connection is closed to the server, Object under destruction.`);
                }
                return await fn(...theArgs);
            };
        }
        else {
            return (...theArgs) => {
                if (this._destroying === true) {
                    throw new Error(`Connection is closed to the server, Object under destruction.`);
                }
                return fn(...theArgs);
            };
        }
    }

    async _subscribe(groupName, consumerName, handler, pollSpan = 1000, payloadsToFetch = 2, subscriptionHandle = _nonSecureId(), readPending = false, idleTime) {
        const intervalHandle = setTimeout(async () => {
            try {
                if (this._pendingRecovery !== null) {
                    payloadsToFetch = await this._pollWithPendingRecovery(groupName, consumerName, handler, pollSpan, payloadsToFetch, idleTime);
                }
                else {
                    const messages = await this._redisClient.xreadgroup("GROUP", groupName, consumerName, "BLOCK", pollSpan, "COUNT", payloadsToFetch, "STREAMS", this._channelName, (readPending === false ? ">" : "0"));
                    if (messages !== null) {
                        let streamPayloads = this._transformResponseToMessage(messages, groupName);
                        if (streamPayloads.length === 0 & readPending === true) {// The server should respond back with zero and not with null response. //Look at usage example https://redis.io/commands/xreadgroup
                            //This means all pending messages are processed for this consumer name.
                            readPending = false;
                        }
                        let nextPayloadToFetch = await handler(streamPayloads);
                        if (nextPayloadToFetch != null && !Number.isNaN(nextPayloadToFetch) && nextPayloadToFetch != "") {
                            payloadsToFetch = Number.parseInt(nextPayloadToFetch);
                        }

                    }
                }
            }
            finally {
                if (this._destroying === false && this._unsubscribe(subscriptionHandle)) {
                    if (payloadsToFetch > 0) {
                        await this._subscribe(groupName, consumerName, handler, pollSpan, payloadsToFetch, subscriptionHandle, readPending, idleTime);
                    }
                }
            }
        }, 0);
        let subscriptions = this._activeSubscriptions.get(subscriptionHandle) || [];
        subscriptions.push(intervalHandle);
        this._activeSubscriptions.set(subscriptionHandle, subscriptions);
        return subscriptionHandle;
    }

    /**
     * Pending recovery poll (opt-in): re-deliver this consumer's unacknowledged messages first;
     * when there are none, claim messages idle for longer than `idleTime` from other consumers
     * (XAUTOCLAIM, Redis >= 6.2) and then read new messages. Empty batches are not passed to the handler.
     * @returns {Promise<number>} payloads to fetch on the next poll
     */
    async _pollWithPendingRecovery(groupName, consumerName, handler, pollSpan, payloadsToFetch, idleTime) {
        const minIdleTime = idleTime === undefined ? this._pendingRecovery.minIdleTime : idleTime;
        let messages = await this._redisClient.xreadgroup("GROUP", groupName, consumerName, "BLOCK", pollSpan, "COUNT", payloadsToFetch, "STREAMS", this._channelName, "0");
        if (messages === null || messages.length === 0 || messages[0][1].length < 1) {
            try {
                if (isVersionAtLeast(await this._getServerVersion(), XAUTOCLAIM_MIN_REDIS_VERSION)) {
                    await this._redisClient.xautoclaim(this._channelName, groupName, consumerName, minIdleTime, XAUTOCLAIM_START_ID);
                }
            } catch (err) {
                // Claiming is best effort; the next poll retries it.
            }
            messages = await this._redisClient.xreadgroup("GROUP", groupName, consumerName, "BLOCK", pollSpan, "COUNT", payloadsToFetch, "STREAMS", this._channelName, ">");
        }
        if (messages !== null) {
            const streamPayloads = this._transformResponseToMessage(messages, groupName);
            let nextPayloadToFetch;
            if (streamPayloads.length > 0) {
                nextPayloadToFetch = await handler(streamPayloads);
            }
            if (nextPayloadToFetch != null && !Number.isNaN(nextPayloadToFetch) && nextPayloadToFetch != "") {
                return Number.parseInt(nextPayloadToFetch);
            }
        }
        return payloadsToFetch;
    }

    /**
     * Reads the server version once (INFO server) and caches it; retried on the next poll when
     * the client is not ready yet.
     */
    async _getServerVersion() {
        if (this.version !== undefined) {
            return this.version;
        }
        try {
            const info = await this._redisClient.info('server');
            const line = String(info).split(/\r?\n/).find((entry) => entry.startsWith('redis_version:'));
            if (line !== undefined) {
                this.version = line.split(':')[1].trim();
            }
        } catch (err) {
            if (this._versionErrorReported === false) {
                this._versionErrorReported = true;
                console.error('redis-streams-broker: unable to read the Redis server version, XAUTOCLAIM is skipped until it succeeds.', err);
            }
        }
        return this.version;
    }

    _unsubscribe(subscriptionHandle) {
        return this._clearSubscription(subscriptionHandle);
    }

    _clearSubscription(subscriptionHandle) {
        if (this._activeSubscriptions.has(subscriptionHandle)) {
            this._activeSubscriptions.get(subscriptionHandle).map(interval => clearInterval(interval));
            this._activeSubscriptions.delete(subscriptionHandle);
            return true;
        }
        else {
            return false;
        }
    }

    async _acknowledgeMessage(groupName, messageId, dropMessage = false) {
        let result;
        if (dropMessage === false) {
            result = await this._redisClient.xack(this._channelName, groupName, messageId);
            return result === 1;
        } else {
            result = await this._redisClient.multi()
                .xack(this._channelName, groupName, messageId)
                .xdel(this._channelName, messageId)
                .exec();
            return result[0][1] === result[1][1] && result[0][1] === 1;
        }
    }

    _transformResponseToMessage(responses, groupName) {
        let payloads = [];
        for (let responseIdx = 0; responseIdx < responses.length; responseIdx++) {
            let streamName = responses[responseIdx][0];
            for (let messageIdIdx = 0; messageIdIdx < responses[responseIdx][1].length; messageIdIdx++) {
                let raw = responses[responseIdx][1][messageIdIdx];
                let messageId = raw[0];
                let payload = { "channel": streamName, "id": messageId, "payload": {}, "raw": raw };
                payload["markAsRead"] = async (dropMessage) => await this._acknowledgeMessage(groupName, messageId, dropMessage);
                payload["markAsRead"] = async (dropMessage) => await this._acknowledgeMessage(groupName, messageId, dropMessage);
                if (raw[1] == null) {
                    //This happens when actual message is rolled over but its still in pending list of the consumer.
                    //Or someone deleted the message from Redis while it was still pending.
                    payload.payload = null;
                }
                else {
                    for (let propertyIdx = 0; propertyIdx < raw[1].length;) {
                        payload.payload[raw[1][propertyIdx]] = raw[1][propertyIdx + 1];
                        propertyIdx += 2;
                    }
                }
                payloads.push(payload);
            }
        }
        return payloads;
    }

    async _groupPendingSummary(groupName) {
        let result = await this._redisClient.xpending(this._channelName, groupName);
        let summary = { "total": result[0], "firstId": result[1], "lastId": result[2], "consumerStats": {} };
        summary.consumerStats = result[3] === null ? {} : result[3].reduce((acc, e) => {
            acc[e[0]] = e[1];
            return acc;
        }, {});
        return summary;
    }

    async joinConsumerGroup(groupName, readFrom = '$') {
        try {
            await this._redisClient.xgroup("CREATE", this._channelName, groupName, readFrom, "MKSTREAM");
        }
        catch (err) {
            const message = err && typeof err.message === 'string' ? err.message : '';
            if (!message.startsWith('BUSYGROUP')) {
                throw err;
            }
        }

        return {
            "name": groupName,
            "readFrom": readFrom,
            "subscribe": async (...theArgs) => await this._subscribe(groupName, ...theArgs),
            "unsubscribe": this._unsubscribe,
            "pendingSummary": async () => await this._groupPendingSummary(groupName)
        }
    }

    async publish(payload, maximumApproximateMessages = 100, failOnMaxMessageCount = false) {
        let keyValuePairs = [];
        const payloadType = typeof payload;
        switch (payloadType) {
            case "object":
                for (const [key, value] of Object.entries(payload)) {
                    if ((value !== null && value !== undefined) && (typeof value === "string" || value instanceof String)) {
                        keyValuePairs.push(key);
                        keyValuePairs.push(value);
                    }
                    else {
                        throw new Error(`Data type of property ${key} is not supported.`);
                    }
                }
                break;
            default:
                throw new Error(`Payload of type ${payloadType} is not supported.`);
        }

        if (keyValuePairs.length === 0) {
            throw new Error(`Payload cannot be empty.`);
        }
        if (maximumApproximateMessages < 0) {
            return await this._redisClient.xadd(this._channelName, '*', ...keyValuePairs);
        }
        else if (maximumApproximateMessages > 0 && failOnMaxMessageCount === true) {
            return new Promise((acc, rej) => {
                this._scriptManager.run('addWithLimit', [this._channelName], [maximumApproximateMessages, ...keyValuePairs], (err, result) => {
                    if (err !== null) {
                        return rej(err);
                    }
                    if (result == null) {
                        return rej(new Error(`Maximum length exceeded!!, limit(${maximumApproximateMessages})`));
                    }
                    acc(result);
                });
            });
        }
        else {
            return await this._redisClient.xadd(this._channelName, 'MAXLEN', '~', maximumApproximateMessages, '*', ...keyValuePairs);
        }
    }

    async memoryFootprint() {
        return await this._redisClient.memory("usage", this._channelName, "samples", 0);
    }

    /**
     * Stops all subscriptions of this broker. Safe to call more than once. The Redis client is
     * owned by the caller and is not closed.
     */
    async destroy() {
        if (this._destroying === true) {
            return true;
        }
        this._destroying = true;
        return Array.from(this._activeSubscriptions.keys())
            .reduce((result, handle) => this._clearSubscription(handle) && result, true);
    }

}

exports.StreamChannelBroker = StreamChannelBroker;
exports.AsyncProcessor = require('./asyncProcessor');
exports.createNodeRedisAdapter = createNodeRedisAdapter;
exports.isNodeRedisClient = isNodeRedisClient;