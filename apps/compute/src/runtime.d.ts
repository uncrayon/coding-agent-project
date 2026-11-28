// The slice of the Workers runtime this Worker uses (Durable Objects, hibernatable WebSockets,
// the Durable Object Container API and `ctx.exports`). Node's types are loaded by the root
// tsconfig, so the Workers WebSocket gets its own name.

interface CfWebSocket {
  accept(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
}

declare class WebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

interface ContainerStartOptions {
  env?: Record<string, string>;
  entrypoint?: string[];
  enableInternet?: boolean;
}

interface CfContainer {
  readonly running: boolean;
  start(options?: ContainerStartOptions): void;
  monitor(): Promise<void>;
  destroy(reason?: unknown): Promise<void>;
  signal(signo: number): void;
  setInactivityTimeout(ms: number): Promise<void>;
  interceptOutboundHttp(target: string, handler: Fetcher): Promise<void>;
  interceptOutboundHttps(target: string, handler: Fetcher): Promise<void>;
}

interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  readonly container?: CfContainer;
  readonly exports: Record<string, Fetcher>;
  acceptWebSocket(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
  getTags(ws: CfWebSocket): string[];
  waitUntil(p: Promise<unknown>): void;
}

interface DurableObjectId {}
interface DurableObjectStub extends Fetcher {}
interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

declare module "cloudflare:workers" {
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected env: Env;
    protected ctx: { waitUntil(p: Promise<unknown>): void };
  }
}
