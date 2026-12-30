import { EventEmitter } from "node:events";
export declare const GATEWAY_PROTOCOL_VERSION: 4;
export interface GatewayErrorShape {
    code: string;
    message: string;
    details?: unknown;
    retryable?: boolean;
    retryAfterMs?: number;
}
export interface GatewayRequestFrame {
    type: "req";
    id: string;
    method: string;
    params?: unknown;
}
export interface GatewayResponseFrame {
    type: "res";
    id: string;
    ok: boolean;
    payload?: unknown;
    error?: GatewayErrorShape;
}
export interface GatewayEventFrame {
    type: "event";
    event: string;
    payload?: unknown;
    seq?: number;
    stateVersion?: unknown;
}
export type GatewayFrame = GatewayRequestFrame | GatewayResponseFrame | GatewayEventFrame;
export interface GatewayDeviceIdentity {
    deviceId: string;
    publicKey: string;
    privateKeyPem: string;
}
export interface GatewayHello {
    type: "hello-ok";
    protocol: number;
    server: {
        version: string;
        connId: string;
    };
    features: {
        methods: string[];
        events: string[];
        capabilities?: string[];
    };
    auth: {
        role: string;
        scopes: string[];
        deviceToken?: string;
    };
    policy: {
        maxPayload: number;
        maxBufferedBytes: number;
        tickIntervalMs: number;
    };
    snapshot: unknown;
}
export type GatewayConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected" | "stopped";
export interface GatewayConnectionStatus {
    state: GatewayConnectionState;
    connected: boolean;
    attempt: number;
    retryInMs?: number;
    error?: string;
}
export interface GatewayClientOptions {
    url?: string;
    token: string;
    clientVersion?: string;
    platform?: string;
    locale?: string;
    userAgent?: string;
    requestTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    reconnect?: boolean;
    reconnectInitialDelayMs?: number;
    reconnectMaxDelayMs?: number;
    reconnectFactor?: number;
    reconnectJitter?: number;
    maxPayloadBytes?: number;
    deviceIdentity?: GatewayDeviceIdentity;
    /** Operator scopes requested during the Gateway handshake. Defaults to read + write. */
    scopes?: string[];
}
export interface GatewayRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}
/** Parses only the transport envelope. Method-specific payloads remain opaque. */
export declare function parseGatewayFrame(raw: string): GatewayFrame;
export declare function encodeGatewayRequest(id: string, method: string, params?: unknown): string;
export declare function buildDeviceAuthPayloadV3(params: {
    deviceId: string;
    clientId: string;
    clientMode: string;
    role: string;
    scopes: string[];
    signedAtMs: number;
    token?: string | null;
    nonce: string;
    platform?: string | null;
    deviceFamily?: string | null;
}): string;
export declare class GatewayProtocolError extends Error {
    constructor(message: string);
}
export declare class GatewayRequestError extends Error {
    readonly code: string;
    readonly details?: unknown;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    constructor(error?: GatewayErrorShape);
}
export declare class GatewayClient extends EventEmitter {
    private readonly options;
    private socket;
    private pending;
    private reconnectTimer;
    private handshakeTimer;
    private connectRequestId;
    private connectionPromise;
    private resolveConnection;
    private rejectConnection;
    private hello;
    private stopped;
    private attempt;
    private lastSeq;
    private state;
    constructor(options: GatewayClientOptions);
    get connected(): boolean;
    get connectionState(): GatewayConnectionState;
    get serverHello(): GatewayHello | undefined;
    start(): Promise<GatewayHello>;
    connect(): Promise<GatewayHello>;
    stop(): void;
    request<T = unknown>(method: string, params?: unknown, options?: GatewayRequestOptions): Promise<T>;
    private openSocket;
    private handleMessage;
    private handleChallenge;
    private handleConnectResponse;
    private handleClose;
    private failAttempt;
    private scheduleReconnect;
    private setStatus;
    private emitError;
    private clearHandshakeTimer;
    private rejectPending;
    private rejectConnect;
    private clearConnectPromise;
}
//# sourceMappingURL=index.d.ts.map