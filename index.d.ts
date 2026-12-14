
export interface PendingRecoveryOptions {
    /** Set to false to disable when passing an object. Defaults to true. */
    enabled?: boolean;
    /** Minimum idle time in milliseconds before another consumer's pending message is claimed. Defaults to 300000. */
    minIdleTime?: number;
}

export interface StreamChannelBrokerOptions {
    /** Custom redis-scripto2 compatible script manager. */
    scriptManager?: any;
    /**
     * Opt-in pending recovery: re-deliver this consumer's unacknowledged messages before new ones and
     * claim messages idle in other consumers (XAUTOCLAIM, Redis >= 6.2). Disabled by default.
     */
    pendingRecovery?: boolean | PendingRecoveryOptions;
}

export interface NodeRedisAdapterOptions {
    /** Invoked whenever a command is re-sent after the socket dropped. Errors thrown are ignored. */
    onRetry?: (details: { command: string; attempt: number; error: Error }) => void;
}

export declare function createNodeRedisAdapter(client: any, options?: NodeRedisAdapterOptions): any;
export declare function isNodeRedisClient(client: any): boolean;

export declare class StreamChannelBroker {
    constructor(redisClient: any, channelName: string, options?: StreamChannelBrokerOptions);
    constructor(redisClient: any, channelName: string, scriptManager: any, options?: StreamChannelBrokerOptions);
    version?: string;
    publish(payload: any, maximumApproximateMessages?: number, failOnMaxMessageCount?: boolean): Promise<string>;
    destroy(): Promise<boolean>;
    joinConsumerGroup(groupName: string, readFrom?: string): Promise<ConsumerGroup>;
    memoryFootprint(): Promise<number>;
}

declare class ConsumerGroup {
    name: string;
    readFrom: string;
    subscribe(consumerName: string, handler: (payload: Payload[]) => Promise<number>, pollSpan?: number, payloadsToFetch?: number, subscriptionHandle?: string, readPending?: boolean, idleTime?: number): Promise<string>;
    unsubscribe(subscriptionHandle: string): Promise<boolean>;
    pendingSummary(): Promise<GroupSummary>;
}

declare class Payload {
    channel: string;
    id: string;
    payload: any;
    markAsRead(deleteMessage?: boolean): Promise<boolean>;
}

declare class GroupSummary {
    total: number;
    firstId: string;
    lastId: string;
    consumerStats: any;
}