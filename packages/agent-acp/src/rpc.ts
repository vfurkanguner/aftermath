/*
 * A JSON-RPC 2.0 client for an Agent Client Protocol agent: one JSON object per line in both
 * directions over the agent's stdio. The transport is abstract so tests drive a fake agent
 * in-process; `stdioTransport` wraps the real child's stdin/stdout.
 */
import type { Readable, Writable } from "node:stream";

export interface Transport {
  readonly send: (line: string) => void;
  readonly onLine: (listener: (line: string) => void) => void;
  /** The other side went away (the child exited, stdout closed). */
  readonly onClose: (listener: (why: string) => void) => void;
  readonly close: () => void;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

type Json = unknown;
export type NotificationHandler = (method: string, params: Json) => void;
/** Answers a server → client request; a throw answers with a JSON-RPC error. */
export type RequestHandler = (method: string, params: Json) => Promise<Json>;

interface Pending {
  readonly resolve: (value: Json) => void;
  readonly reject: (error: Error) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class RpcClient {
  private nextId = 1;
  private readonly pending = new Map<number | string, Pending>();
  private closedWhy: string | null = null;
  private notificationHandler: NotificationHandler = () => {};
  private requestHandler: RequestHandler = async (method) => {
    throw new RpcError(`unsupported request ${method}`, -32601);
  };
  private readonly closeListeners: Array<(why: string) => void> = [];

  constructor(private readonly transport: Transport) {
    transport.onLine((line) => this.receive(line));
    transport.onClose((why) => this.fail(why));
  }

  get closed(): boolean {
    return this.closedWhy !== null;
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  onClose(listener: (why: string) => void): void {
    if (this.closedWhy !== null) listener(this.closedWhy);
    else this.closeListeners.push(listener);
  }

  request<T>(method: string, params: Json): Promise<T> {
    if (this.closedWhy !== null) return Promise.reject(new RpcError(this.closedWhy, null));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    if (this.closedWhy !== null) return;
    this.send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  close(): void {
    this.fail("closed");
    this.transport.close();
  }

  private send(message: Record<string, unknown>): void {
    try {
      this.transport.send(JSON.stringify(message));
    } catch (error) {
      this.fail(error instanceof Error ? error.message : "write failed");
    }
  }

  private fail(why: string): void {
    if (this.closedWhy !== null) return;
    this.closedWhy = why;
    for (const pending of this.pending.values()) pending.reject(new RpcError(why, null));
    this.pending.clear();
    for (const listener of this.closeListeners.splice(0)) listener(why);
  }

  private receive(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return; // Not protocol (a stray log line): ignored, never echoed.
    }
    if (!isRecord(message)) return;
    const { id, method } = message;
    const hasId = typeof id === "number" || typeof id === "string";
    if (typeof method === "string" && hasId) {
      void this.answer(id, method, message["params"]);
    } else if (typeof method === "string") {
      try {
        this.notificationHandler(method, message["params"]);
      } catch {
        // A failing handler never takes the connection down.
      }
    } else if (hasId) {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      const error = message["error"];
      if (isRecord(error)) {
        const code = typeof error["code"] === "number" ? error["code"] : null;
        pending.reject(new RpcError(typeof error["message"] === "string" ? error["message"] : "error", code));
      } else {
        pending.resolve(message["result"]);
      }
    }
  }

  private async answer(id: number | string, method: string, params: Json): Promise<void> {
    try {
      const result = await this.requestHandler(method, params);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const code = error instanceof RpcError && error.code !== null ? error.code : -32603;
      this.send({ jsonrpc: "2.0", id, error: { code, message: error instanceof Error ? error.message : "error" } });
    }
  }
}

/** Lines over a child's stdio. stderr is never read into the thread (it may carry anything). */
export const stdioTransport = (stdout: Readable, stdin: Writable, onExit: (listener: (why: string) => void) => void): Transport => {
  const lineListeners: Array<(line: string) => void> = [];
  const closeListeners: Array<(why: string) => void> = [];
  let buffer = "";
  let closed = false;
  const close = (why: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(why);
  };
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    const searchFrom = buffer.length;
    buffer += chunk;
    let start = 0;
    let newline = buffer.indexOf("\n", searchFrom);
    while (newline !== -1) {
      const line = buffer.slice(start, newline);
      start = newline + 1;
      for (const listener of lineListeners) listener(line);
      newline = buffer.indexOf("\n", start);
    }
    if (start > 0) buffer = start === buffer.length ? "" : buffer.slice(start);
  });
  stdout.on("close", () => close("the agent closed its output"));
  stdin.on("error", () => close("the agent input closed"));
  onExit(close);
  return {
    send: (line) => {
      stdin.write(`${line}\n`);
    },
    onLine: (listener) => {
      lineListeners.push(listener);
    },
    onClose: (listener) => {
      closeListeners.push(listener);
    },
    close: () => {
      stdin.end();
      close("closed");
    },
  };
};
