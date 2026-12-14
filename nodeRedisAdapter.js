/*
 * Adapter exposing the ioredis-style surface used by StreamChannelBroker and redis-scripto2
 * (variadic lower-case stream commands, `multi().xack().xdel().exec()` returning [err, reply]
 * tuples, callback-style `info`/`send_command`, `on('connect')`) on top of a node-redis v4+
 * client or cluster. Commands are sent raw with `sendCommand`, so RESP2 replies keep exactly
 * the shape ioredis returns (RESP3 stream replies are normalized to it). The wrapped client is
 * never mutated or closed by this adapter.
 */
const crypto = require('crypto');

const ADAPTER_MARKER = Symbol.for('redis-streams-broker.nodeRedisAdapter');
const BROKER_COMMANDS = ['xadd', 'xack', 'xdel', 'xgroup', 'xpending', 'xautoclaim', 'xreadgroup', 'memory'];
const READ_ONLY_COMMANDS = new Set(['INFO', 'XPENDING', 'MEMORY']);
// A lost reply must not be replayed automatically: it would publish/run the script twice.
const NON_RETRYABLE_COMMANDS = new Set(['XADD', 'EVAL', 'EVALSHA']);
const MAX_ATTEMPTS = 3;
const sharedAdapters = new WeakMap();

function isAdapter(client) {
    return !!client && client[ADAPTER_MARKER] === true;
}

/**
 * Detects a node-redis v4+ client or cluster. ioredis and redis v3 expose `send_command`
 * and lower-case stream commands, so they are passed to the broker unchanged.
 */
function isNodeRedisClient(client) {
    return !!client &&
        !isAdapter(client) &&
        typeof client.sendCommand === 'function' &&
        typeof client.send_command !== 'function' &&
        typeof client.xreadgroup !== 'function';
}

function isClusterClient(client) {
    return typeof client.nodeClient === 'function';
}

/**
 * RESP3 (node-redis v6 default) returns XREADGROUP as a map { stream: entries }; the broker
 * expects the RESP2 shape [[stream, entries]]. Every other command used has the same shape.
 */
function toResp2StreamReply(reply) {
    if (reply === null || reply === undefined || Array.isArray(reply)) {
        return reply;
    }
    if (reply instanceof Map) {
        return Array.from(reply.entries());
    }
    return typeof reply === 'object' ? Object.entries(reply) : reply;
}

// SocketClosedUnexpectedlyError keeps name 'Error' in node-redis, so match the class name/message.
function isConnectionDropError(err) {
    return !!err && ((err.constructor && err.constructor.name === 'SocketClosedUnexpectedlyError') ||
        err.message === 'Socket closed unexpectedly');
}

function isMultiErrorReply(err) {
    return !!err && Array.isArray(err.replies) && Array.isArray(err.errorIndexes);
}

function toArgument(value) {
    return Buffer.isBuffer(value) ? value : String(value);
}

/**
 * Returns the key used for cluster slot routing of a raw command.
 * @param {Array<string|Buffer>} args command name followed by its arguments
 */
function getFirstKey(args) {
    switch (String(args[0]).toUpperCase()) {
        case 'XGROUP':
        case 'MEMORY':
            return args[2];
        case 'XREADGROUP': {
            const index = args.findIndex((arg) => String(arg).toUpperCase() === 'STREAMS');
            return index >= 0 ? args[index + 1] : undefined;
        }
        case 'EVAL':
        case 'EVALSHA':
            return Number(args[2]) > 0 ? args[3] : undefined;
        case 'INFO':
        case 'SCRIPT':
        case 'PING':
            return undefined;
        default:
            return args[1];
    }
}

function withCallback(promise, callback) {
    if (typeof callback !== 'function') {
        return promise;
    }
    promise.then((reply) => callback(null, reply), (err) => callback(err));
    return undefined;
}

function toTupleReplies(replies, errorIndexes = []) {
    return replies.map((reply, index) => (errorIndexes.includes(index) ? [reply, null] : [null, reply]));
}

/**
 * Wraps a connected (or connecting) node-redis v4+ client/cluster for use with StreamChannelBroker.
 * Connection management, authentication and shutdown stay with the caller.
 * @param {*} client node-redis client or cluster (RESP2 or RESP3)
 * @param {object} [options]
 * @param {function} [options.onRetry] called as onRetry({ command, attempt, error }) whenever a
 * command is re-sent after the socket dropped; errors thrown by the hook are ignored
 */
function createNodeRedisAdapter(client, options = {}) {
    if (isAdapter(client)) {
        return client;
    }
    if (!isNodeRedisClient(client)) {
        throw new TypeError('createNodeRedisAdapter expects a node-redis v4+ client or cluster.');
    }

    const isCluster = isClusterClient(client);
    const scriptsBySha = new Map();
    const connectListeners = [];

    function notifyRetry(details) {
        if (typeof options.onRetry !== 'function') {
            return;
        }
        try {
            options.onRetry(details);
        } catch (hookError) {
            // Metrics hooks must never break stream processing.
        }
    }

    async function withConnectionRetry(commandName, operation) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await operation();
            } catch (err) {
                const canRetry = !NON_RETRYABLE_COMMANDS.has(commandName) &&
                    attempt < MAX_ATTEMPTS &&
                    isConnectionDropError(err);
                if (!canRetry) {
                    throw err;
                }
                notifyRetry({ command: commandName, attempt, error: err });
            }
        }
    }

    function sendRaw(args) {
        return isCluster
            ? client.sendCommand(getFirstKey(args), READ_ONLY_COMMANDS.has(args[0]), args)
            : client.sendCommand(args);
    }

    function execute(rawArgs) {
        const args = rawArgs.map(toArgument);
        args[0] = String(args[0]).toUpperCase();
        return withConnectionRetry(args[0], () => sendRaw(args));
    }

    async function loadScript(script) {
        scriptsBySha.set(crypto.createHash('sha1').update(script).digest('hex'), script);
        if (!isCluster) {
            return execute(['SCRIPT', 'LOAD', script]);
        }
        // Load on every master so EVALSHA succeeds whichever slot it is routed to.
        const shas = await Promise.all(client.masters.map(async (master) => {
            const nodeClient = await client.nodeClient(master);
            return nodeClient.sendCommand(['SCRIPT', 'LOAD', script]);
        }));
        return shas[0];
    }

    async function evalSha(args) {
        try {
            return await execute(['EVALSHA', ...args]);
        } catch (err) {
            // Script cache is lost after a restart/failover; the script did not run, so EVAL is safe.
            const script = scriptsBySha.get(String(args[0]));
            if (script !== undefined && err && typeof err.message === 'string' && err.message.startsWith('NOSCRIPT')) {
                return execute(['EVAL', script, ...args.slice(1)]);
            }
            throw err;
        }
    }

    function execMulti(commands) {
        const firstKey = commands.length ? getFirstKey(commands[0]) : undefined;
        return withConnectionRetry('MULTI', async () => {
            const transaction = isCluster ? client.multi(firstKey) : client.multi();
            for (const args of commands) {
                if (!isCluster) {
                    transaction.addCommand(args);
                } else if (transaction.addCommand.length >= 4) {
                    // node-redis v5+: addCommand(firstKey, isReadonly, args, transformReply)
                    transaction.addCommand(firstKey, false, args);
                } else {
                    // node-redis v4: addCommand(firstKey, args, transformReply)
                    transaction.addCommand(firstKey, args);
                }
            }
            try {
                return toTupleReplies(await transaction.exec());
            } catch (err) {
                if (isMultiErrorReply(err)) {
                    return toTupleReplies(err.replies, err.errorIndexes);
                }
                throw err;
            }
        });
    }

    function onClientReady() {
        connectListeners.slice().forEach((listener) => listener());
    }

    const adapter = {
        [ADAPTER_MARKER]: true,

        info(section, callback) {
            return withCallback(execute(['INFO', section]), callback);
        },

        send_command(command, args = [], callback) {
            const commandName = String(command).toUpperCase();
            let promise;
            if (commandName === 'SCRIPT' && String(args[0]).toUpperCase() === 'LOAD') {
                promise = loadScript(args[1]);
            } else if (commandName === 'EVALSHA') {
                promise = evalSha(args);
            } else {
                promise = execute([commandName, ...args]);
            }
            return withCallback(promise, callback);
        },

        multi() {
            const queued = [];
            const chain = { exec: () => execMulti(queued) };
            for (const command of BROKER_COMMANDS) {
                chain[command] = (...args) => {
                    queued.push([command.toUpperCase(), ...args].map(toArgument));
                    return chain;
                };
            }
            return chain;
        },

        /*
         * redis-scripto2 reloads scripts on 'connect' and resets its SHA cache on 'error'.
         * node-redis is only usable after 'ready' (post AUTH), so 'connect' maps to it with a
         * single shared listener. 'error' is not forwarded: attaching an error listener to the
         * caller's client would change its unhandled-error behaviour, and NOSCRIPT already
         * falls back to EVAL.
         */
        on(event, listener) {
            if (event === 'connect' && typeof listener === 'function') {
                if (connectListeners.length === 0) {
                    client.on(isCluster ? 'node-ready' : 'ready', onClientReady);
                }
                connectListeners.push(listener);
            }
            return adapter;
        },
    };

    for (const command of BROKER_COMMANDS) {
        adapter[command] = (...args) => execute([command, ...args]);
    }
    adapter.xreadgroup = async (...args) => toResp2StreamReply(await execute(['xreadgroup', ...args]));

    return adapter;
}

/**
 * Returns one adapter per node-redis client so brokers sharing a client share its listeners.
 */
function getSharedNodeRedisAdapter(client) {
    let adapter = sharedAdapters.get(client);
    if (!adapter) {
        adapter = createNodeRedisAdapter(client);
        sharedAdapters.set(client, adapter);
    }
    return adapter;
}

module.exports = {
    createNodeRedisAdapter,
    getSharedNodeRedisAdapter,
    isNodeRedisClient,
    getFirstKey,
};
