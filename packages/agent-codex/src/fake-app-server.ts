/*
 * An in-process stand-in for `codex app-server` (tests only): it answers requests with handlers
 * the test sets, records everything the client sent, and can push notifications and server
 * requests (approvals) the way the real server does.
 */
import type { CodexChild, SpawnRequest } from "./index.js";
import type { Transport } from "./rpc.js";

export interface SentMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

type Handler = (params: unknown, server: FakeAppServer) => unknown;

/** The answer's `activePermissionProfile` for thread/start or resume params. */
export const activeProfile = (params: unknown) => {
  const named = typeof params === "object" && params !== null ? (params as { permissions?: unknown }).permissions : undefined;
  return { activePermissionProfile: typeof named === "string" ? { id: named, extends: null } : null };
};

export class FakeAppServer {
  readonly sent: SentMessage[] = [];
  readonly spawns: SpawnRequest[] = [];
  private readonly handlers = new Map<string, Handler>();
  private lineListener: (line: string) => void = () => {};
  private closeListener: (why: string) => void = () => {};
  private readonly answers = new Map<number | string, (result: unknown) => void>();
  private serverRequestId = 1000;
  closed = false;
  /** A pid the spawned "child" reports (tests of the pid record); none by default. */
  pid: number | undefined = undefined;

  constructor() {
    this.on("initialize", () => ({ userAgent: "codex_cli_rs/0.140.1 (Mac OS 26.1; arm64) aftermath" }));
    // As codex-cli 0.177.3 does: a named profile (`permissions`) is reported as the active one;
    // the older sandbox modes report none.
    this.on("thread/start", (params) => ({ thread: { id: "codex-thread-1" }, ...activeProfile(params) }));
    this.on("thread/resume", (params) => ({ thread: { id: (params as { threadId: string }).threadId }, ...activeProfile(params) }));
    this.on("turn/start", () => ({ turn: { id: "codex-turn-1", status: "inProgress" } }));
    this.on("turn/interrupt", () => ({}));
    // The account's own Codex config: no MCP servers unless a test sets some.
    this.on("config/read", () => ({ config: {} }));
    // The network filter is on, as a turn with allowed hosts asks (0.180.0).
    this.on("experimentalFeature/list", () => ({ data: [{ name: "network_proxy", enabled: true }], nextCursor: null }));
  }

  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler);
    return this;
  }

  requests(method: string): ReadonlyArray<SentMessage> {
    return this.sent.filter((m) => m.method === method);
  }

  /** The adapter's spawn seam. */
  readonly spawn = (req: SpawnRequest): CodexChild => {
    this.spawns.push(req);
    this.closed = false;
    const transport: Transport = {
      send: (line) => this.receive(line),
      onLine: (listener) => {
        this.lineListener = listener;
      },
      onClose: (listener) => {
        this.closeListener = listener;
      },
      close: () => {
        this.closed = true;
      },
    };
    return this.pid === undefined ? { transport } : { transport, pid: this.pid };
  };

  notify(method: string, params: unknown): void {
    this.emit({ jsonrpc: "2.0", method, params });
  }

  /** A server → client request; resolves with the client's result. */
  ask(method: string, params: unknown): Promise<unknown> {
    const id = this.serverRequestId++;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.emit({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** The child dies. */
  die(why = "codex app-server exited (1)"): void {
    this.closed = true;
    this.closeListener(why);
  }

  emitRaw(line: string): void {
    queueMicrotask(() => this.lineListener(line));
  }

  private emit(message: unknown): void {
    this.emitRaw(JSON.stringify(message));
  }

  private receive(line: string): void {
    const message = JSON.parse(line) as SentMessage;
    this.sent.push(message);
    if (message.method === undefined && message.id !== undefined) {
      const answer = this.answers.get(message.id);
      this.answers.delete(message.id);
      answer?.(message.error === undefined ? message.result : { error: message.error });
      return;
    }
    if (message.id === undefined || message.method === undefined) return;
    const handler = this.handlers.get(message.method);
    const id = message.id;
    if (handler === undefined) {
      this.emit({ jsonrpc: "2.0", id, error: { code: -32601, message: `no handler for ${message.method}` } });
      return;
    }
    // A handler may answer later (a promise: a slow thread start).
    void Promise.resolve()
      .then(() => handler(message.params, this))
      .then(
        (result) => this.emit({ jsonrpc: "2.0", id, result }),
        (error: unknown) =>
          this.emit({ jsonrpc: "2.0", id, error: { code: -32000, message: error instanceof Error ? error.message : "error" } }),
      );
  }
}
