# Changelog

## 2.0.0

Major version because the default consumer behaviour differs from the 1.0.1 fork that enabled pending recovery unconditionally; consumers pinned to `^1.x` are not upgraded implicitly.

### Features

- **node-redis v4+ support.** `StreamChannelBroker` detects node-redis v4/v5/v6 clients and clusters and wraps them automatically (one shared adapter per client). Also exported: `createNodeRedisAdapter(client, { onRetry })` and `isNodeRedisClient(client)`.
  - Raw commands keep ioredis reply shapes; RESP3 `XREADGROUP` replies (node-redis v6 default) are normalized.
  - Cluster: commands routed by stream key, Lua scripts loaded on every master, v4 and v5+ transaction APIs supported.
  - `EVALSHA` falls back to `EVAL` on `NOSCRIPT` (script cache lost after restart/failover).
  - Commands are re-sent up to 3 times after `Socket closed unexpectedly`, except `XADD`/`EVAL`/`EVALSHA` (no duplicate publishes).
  - The client is never mutated or closed; no `error` listener is attached to it.
  - ioredis clients are passed through unchanged.
- **Opt-in pending recovery** (`new StreamChannelBroker(client, name, { pendingRecovery: true | { minIdleTime } })`), equivalent to the 1.0.1 fork behaviour: own pending messages are re-delivered first, otherwise messages idle longer than `minIdleTime` (default 300000 ms) are claimed with `XAUTOCLAIM` (Redis >= 6.2), then new messages are read; empty batches are not passed to the handler. Disabled by default (upstream behaviour). Compared to 1.0.1:
  - Redis versions are compared numerically (1.0.1 used `parseFloat`, treating 6.10 as 6.1).
  - The per-subscription `idleTime` argument is kept on every poll (1.0.1 dropped it after the first poll).
  - The server version is read lazily and retried until it succeeds, so `XAUTOCLAIM` also works when the client connects after the broker is created.
- New options argument: `constructor(redisClient, channelName, options)`; the legacy `constructor(redisClient, channelName, scriptManager)` signature still works.
- TypeScript definitions updated (`failOnMaxMessageCount` stays optional, `readFrom` is optional).

### Bug fixes

- **`destroy()` did not stop subscriptions.** It iterated `Map.prototype.keys` without calling it, so no subscription was cancelled, and a second call threw. It now cancels every active subscription, returns `true`, can be called repeatedly and still leaves the caller-owned Redis client open.
- **`joinConsumerGroup()` swallowed every error.** The check `!err.message === '...'` was always false. Only `BUSYGROUP` (group already exists) is ignored now; all other errors (e.g. `WRONGTYPE`, `NOAUTH`, connection errors) are rejected to the caller.

### Upgrade notes

- Applications that relied on the 1.0.1 pending-first / `XAUTOCLAIM` behaviour must pass `{ pendingRecovery: true }` to the constructor.
- `joinConsumerGroup()` can now reject; handle the error where groups are joined.
