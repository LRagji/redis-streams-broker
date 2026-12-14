const url = process.env.REDIS_URL || "redis://127.0.0.1:6379/";

function ioredis(packageName) {
    return {
        name: `${packageName}@${require(`${packageName}/package.json`).version}`,
        create: async () => {
            const Redis = require(packageName);
            return new (Redis.default || Redis)(url);
        },
        flushall: (client) => client.flushall(),
        set: (client, key, value) => client.set(key, value),
        ping: (client) => client.ping(),
        quit: (client) => client.quit(),
    };
}

function nodeRedis(packageName, clientOptions = {}) {
    const protocol = clientOptions.RESP ? ` RESP${clientOptions.RESP}` : '';
    return {
        name: `node-${packageName}@${require(`${packageName}/package.json`).version}${protocol}`,
        nodeRedis: true,
        create: async () => {
            const client = require(packageName).createClient({ url, ...clientOptions });
            client.on('error', () => { });
            await client.connect();
            return client;
        },
        flushall: (client) => client.flushAll(),
        set: (client, key, value) => client.set(key, value),
        ping: (client) => client.ping(),
        quit: (client) => (typeof client.close === 'function' ? client.close() : client.quit()),
    };
}

// node-redis v6 defaults to RESP3; RESP2 is covered explicitly as well.
const all = [ioredis('ioredis'), ioredis('ioredis6'), nodeRedis('redis4'), nodeRedis('redis5'), nodeRedis('redis'), nodeRedis('redis', { RESP: 2 })];

// CLIENTS=ioredis,node-redis@6 narrows the matrix by name prefix.
const filter = (process.env.CLIENTS || "").split(',').map((entry) => entry.trim()).filter(Boolean);
module.exports = filter.length === 0 ? all : all.filter((client) => filter.some((prefix) => client.name.startsWith(prefix)));
