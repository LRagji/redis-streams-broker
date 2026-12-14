# redis-streams-broker

This package is based on [redis stream](https://github.com/LRagji/redis-streams-broker) data type which provides you with following features

1. Broker to redis stream which can be used as centralized que between microservices. (Using Redis)
2. Support for injectable redis client: [ioredis](https://www.npmjs.com/package/ioredis) or [node-redis](https://www.npmjs.com/package/redis) v4+ (standalone or cluster, RESP2 or RESP3)
3. Guarantee of message delivery via consumer acknowledgements.
4. Consumer Group functionality for scalability. (Just like Kafka)
5. Option to drop a message when its acked, thus keeping memory footprint in check.
6. Optional pending recovery: re-deliver unacknowledged messages and claim messages left behind by crashed consumers (`XAUTOCLAIM`).

## Getting Started

1. Install using `npm -i redis-streams-broker`
2. Require in your project. `const brokerType = require('redis-streams-broker').StreamChannelBroker;`
3. Run redis on local docker if required. `docker run --name streamz -p 6379:6379 -itd --rm redis:latest`
4. Instantiate with a redis client and name for the stream. `const broker = new brokerType(redisClient, name);`
5. All done, Start using it!!.

## Using node-redis (v4, v5, v6)

Pass a connected node-redis client or cluster directly; the broker detects it and wraps it in an internal adapter. The adapter sends raw commands so replies match ioredis, routes cluster commands by stream key, loads Lua scripts on every master (falling back from `EVALSHA` to `EVAL` after a script-cache flush) and re-sends idempotent commands when the socket drops (never `XADD`/`EVAL`). It does not mutate, re-authenticate or close your client: connection management, authentication and shutdown stay with the application.

With node-redis v6, RESP3 is the default. Choose the protocol in the node-redis client options; the broker accepts either and normalizes RESP3 stream-read replies internally. For RESP2, set `RESP: 2`:

```javascript
const { createClient } = require("redis");
const { StreamChannelBroker } = require("redis-streams-broker");

const redisClient = createClient({
  url: "redis://127.0.0.1:6379",
  RESP: 2, // Use RESP: 3 for RESP3; node-redis v6 defaults to RESP3.
});
await redisClient.connect();
const broker = new StreamChannelBroker(redisClient, "Queue");
```

Need metrics for retried commands? Create the adapter yourself and pass it instead of the client:

```javascript
const {
  StreamChannelBroker,
  createNodeRedisAdapter,
} = require("redis-streams-broker");
const adapter = createNodeRedisAdapter(redisClient, {
  onRetry: ({ command, attempt, error }) => retryCounter.add(1, { command }), // errors thrown here are ignored
});
const broker = new StreamChannelBroker(adapter, "Queue");
```

## Pending recovery (opt-in)

By default consumers only read new messages (or their own pending list once when `readPending` is `true`). Enable `pendingRecovery` to make every poll:

1. Re-deliver this consumer's unacknowledged messages first (until they are acked).
2. When it has none, claim messages pending longer than `minIdleTime` on other consumers in the group with `XAUTOCLAIM` (Redis >= 6.2, skipped on older servers).
3. Then read new messages. Empty batches are not passed to the handler.

```javascript
const broker = new StreamChannelBroker(redisClient, "Queue", {
  pendingRecovery: { minIdleTime: 300000 }, // or `true` for the 300000 ms default
});
```

A handler that never acknowledges a message will receive it again on every poll, so acknowledge (or drop) poison messages explicitly.

## Examples/Code snippets

1. Please find example code for injectable ioredis client [here](https://github.com/LRagji/redis-streams-broker/blob/master/examples/ioredis.js)
2. Please find example code for injectable custom client [here](https://github.com/LRagji/redis-streams-broker/blob/master/examples/custom.js)
3. Please find multi threading examples [here](https://github.com/LRagji/redis-streams-broker/tree/master/examples/H-Scalling%20idempotent%20operation)
4. Please find async processing examples [here](https://github.com/LRagji/redis-streams-broker/tree/master/examples/Stream%20Processing)

```javascript
const Redis = require("ioredis");
const redisConnectionString = "redis://127.0.0.1:6379/";
const qName = "Queue";
const redisClient = new Redis(redisConnectionString);
const brokerType = require("redis-streams-broker").StreamChannelBroker;
const broker = new brokerType(redisClient, qName);

//Used to publish a paylod on stream.
const payloadId = await broker.publish({ a: "Hello", b: "World" });

//Creates a consumer group to receive payload
const consumerGroup = await broker.joinConsumerGroup("MyGroup");

//Registers a new consumer with Name and Callback for message handlling.
const subscriptionHandle = await consumerGroup.subscribe(
  "Consumer1",
  newMessageHandler,
);

// Handler for arriving Payload
async function newMessageHandler(payloads) {
  for (let index = 0; index < payloads.length; index++) {
    try {
      const element = payloads[index];
      console.log("Payload Id:", element.id); //Payload Id
      console.log("Payload Received from :", element.channel); //Stream name
      console.log("Actual Payload:", element.payload); //Actual Payload
      await element.markAsRead(); //Payload is marked as delivered or Acked also optionaly the message can be dropped.
    } catch (exception) {
      console.error(exception);
    }
  }
}

//Provides summary of payloads which have delivered but not acked yet.
const summary = await consumerGroup.pendingSummary();

//Unsubscribes the consumer from the group.
const sucess = consumerGroup.unsubscribe(subscriptionHandle);

//Amount of memory consumed by this stream in bytes.
const consumedMem = await broker.memoryFootprint();
```

## Built with

1. Authors :heart for Open Source.
2. [nanoid](https://www.npmjs.com/package/nanoid#js) for auto generating subscribtion handles.
3. [redis-scripto2](https://www.npmjs.com/package/redis-scripto2) for handling lua scripts.
4. [relief-valve](https://www.npmjs.com/package/relief-valve) future refactoring to be open to any redis connection lib.

## Contributions

1. New ideas/techniques are welcomed.
2. Raise a Pull Request.

## Current Version:

2.0.0 (see [CHANGELOG.md](./CHANGELOG.md))

## Tests

`npm test` starts Redis in Docker and runs the component suite against ioredis 4/6 and node-redis 4/5/6 (RESP2 and RESP3). Use `CLIENTS=node-redis@6` to narrow the client matrix and `REDIS_URL` to target another server.

## License

This project is contrubution to public domain and completely free for use, view [LICENSE.md](/license.md) file for details.

## API

Class `StreamChannelBroker`

1. `constructor(redisClient: any, channelName: string, options?: StreamChannelBrokerOptions)`

   Creates a broker instance. (`constructor(redisClient, channelName, scriptManager, options?)` is still supported.)

   `redisClient`: Injectable redis client which will be used to send commands to redis server: ioredis, node-redis v4+ client/cluster (wrapped automatically) or an adapter from `createNodeRedisAdapter`.

   `channelName`: Name of the stream key, if this doesnot exists it will be created on first push or group subscription.

   `options.pendingRecovery`: `true` or `{ enabled?: boolean, minIdleTime?: number }` to enable pending recovery (see above). Disabled by default.

   `options.scriptManager`: Custom redis-scripto2 compatible script manager.

2. `publish(payload: any, maximumApproximateMessages?: number, failOnMaxMessageCount:boolean): Promise<string>;`

   Publishes provided message into the stream and returns id generated by server.

   `payload`: A JS object containing properties which are passed as key values pairs.

   `maximumApproximateMessages`: Appropiate length of the stream it is equal to `~ MAXLENGTH` option in redis. Defaulted to 100, If negative number is passed then it behaves as non capped stream.

   `failOnMaxMessageCount`: if `maximumApproximateMessages` is positive number and `failOnMaxMessageCount` is set to true then it will only publish messages untill it reaches the maximum count post that it will start failling by returning null as message id, default value is false.

3. `joinConsumerGroup(groupName: string, readFrom: string): Promise<ConsumerGroup>`

   Creates a consumer group on the given redis stream with information provided, if the group exists does nothing returning a `ConsumerGroup` object. Any other error (for example `WRONGTYPE` or a connection error) is rejected to the caller.

   `groupName`: Name of the group to be created ot joined.

   `readFrom`: Id of the mesage to start reading from. defaulted to `$` to only read new messages recevied on redis, check [redis docs](https://redis.io/commands/xgroup) for more info.

4. `memoryFootprint(): Promise<number>`

   Returns number of bytes consumed by the current stream.

5. `destroy(): Promise<boolean>;`

   Unsubscribes all the handles that were subscribed to this instance. Safe to call more than once; the redis client is not closed.

Class `ConsumerGroup`

1.  `subscribe(consumerName: string, handler: (payload: Payload[]) => Promise<boolean>, pollSpan?: number, payloadsToFetch?: number, subscriptionHandle?: string, readPending?: boolean, idleTime?: number): Promise<string>`

    Subscribes to stream to start receiving events when new payload arrives, this internally creates a polling system to check for new messages in stream. returns subscription name.

    `consumerName`: Name of the consumer who is subscribing via the consumer group object.

    `handler`: A callback function which will be invoked when new message a.k.a payload(s) arrive. Should be of signature `(payload: Payload[]) => Promise<number>` should be async & return from this function is number of messages to fetch from redis(expected +ve number; -ve or 0 will unsubscribe from the group stopping all further reads from stream,if NAN then defaults to number provided when subscribing), look at `Payload` class below for more details.

    `pollSpan`: Number of millisecond to wait after completion of handler to check for next available message in stream. Defaulted to 1000 milliseconds.

    `payloadsToFetch`: Maximum number of messages to fetch in one poll to server this is simillar to `COUNT` command in redis, this is optional and defaulted to 2.

    `subscriptionHandle`: Name for subscription handler this is what will be returned from the function, this is defaulted to unique shortid.

    `readPending`: If set to `true` will read all messages from start of the stream ie: Id = 0 which are in pending list of this consumer and group, once all pending are read it will automatically switch to latest messages from the stream. If set to `false` it will always look for new message from the stream, this is defaulted to `false`. Ignored when `pendingRecovery` is enabled (pending messages are always read first).

    `idleTime`: Only used when `pendingRecovery` is enabled; overrides `pendingRecovery.minIdleTime` (milliseconds) for this subscription. It does not enable recovery on its own.

2.  `unsubscribe(subscriptionHandle: string): Promise<boolean>`

    Unsubscribes from the stream for the given subscriptionhandle, returns true for sucess and false for failure.

    `subscriptionHandle`: Name of the subscription handle which was returned by subscribe api.

3.  `pendingSummary(): Promise<GroupSummary>`

    Returns details of the pending items for the given group by exposing `GroupSummary` object.

Class `Payload`

1. `channel: string`: Name of the stream key in redis.
2. `id: string`: Id of the message being received.
3. `payload: any`: Actual payload to processs.
4. `markAsRead(deleteMessage?: boolean): Promise<boolean>`

   This function helps to ack the payload as read or processed, returns status of the operation via boolean return type `true` indicating success.

   `deleteMessage`: if set to `true` it will ack & delete the message from the stream if set to `false` will only ack the message defaulted to false.

Class `GroupSummary`

1. `total: number`: This is the total number of messages in pending list.
2. `firstId: string`: Id of the first message which is pending.
3. `lastId: string`: Id of the last message which is pending.
4. `consumerStats: any`: Extra information provided by `XPENDING` command.
