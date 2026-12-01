import type { KeyObject } from "node:crypto";
import WebSocket from "ws";
import { signedHeaders } from "./remote-signer";

/*
 * Phase 14, Task 9: a paired device's RPC socket to a host's LAN listener, from this process (the
 * client link of Task 7 does the same through a client's own server). The upgrade to `/rpc` is
 * signed with the device key (`signedHeaders`); after that it is the Effect RPC JSON protocol the
 * renderer speaks (`Request`, `Chunk` + `Ack`, `Exit`, `Interrupt`, `Ping`/`Pong`). Several calls
 * and streams share one socket, as the renderer's do.
 */

export const LAN_RPC_PATH = "/rpc";
const RPC_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 10_000;

export type RemoteDevice = { deviceId: string; deviceKey: KeyObject };

/** A failure's own fields (`what`, `id`, `projectId`, …) as the host encoded them. */
export type RemoteExit =
  | { ok: true; value: unknown }
  | { ok: false; tag: string; error: Record<string, unknown> | undefined };

export type RemoteStream = {
  /** Every value received so far, in order. */
  readonly values: unknown[];
  /** The stream's end: its exit and when it arrived (`Date.now()`). */
  readonly ended: Promise<RemoteExit & { at: number }>;
  /** The values once `until` holds (rejects after `ms`, or when the stream ends first). */
  waitFor: (until: (values: unknown[]) => boolean, ms?: number) => Promise<unknown[]>;
  /** Ends the stream from this side. */
  interrupt: () => void;
};

export type RemoteSession = {
  /** One call; a stream RPC answers with its first chunk (then is interrupted) or its exit. */
  call: (tag: string, payload: unknown) => Promise<RemoteExit>;
  stream: (tag: string, payload: unknown) => RemoteStream;
  close: () => void;
  /** Resolves when the socket closes (either side). */
  readonly closed: Promise<number>;
};

type ExitMessage = { _tag: string; value?: unknown; cause?: unknown };

const toExit = (exit: ExitMessage): RemoteExit => {
  if (exit._tag === "Success") return { ok: true, value: exit.value };
  const causes = (Array.isArray(exit.cause) ? exit.cause : [exit.cause]) as {
    _tag?: string;
    error?: { _tag?: string } & Record<string, unknown>;
    defect?: unknown;
  }[];
  const fail = causes.find((c) => c?._tag === "Fail");
  if (fail !== undefined) return { ok: false, tag: fail.error?._tag ?? "unknown", error: fail.error };
  const interrupted = causes.some((c) => c?._tag === "Interrupt");
  return { ok: false, tag: interrupted ? "Interrupt" : `defect: ${JSON.stringify(exit.cause).slice(0, 200)}`, error: undefined };
};

/**
 * Opens a signed `/rpc` socket on the host's LAN port (loopback in tests). Rejects with the
 * upgrade's status when the host refuses it (a bare 401 for an unsigned or unknown device).
 */
export async function remoteSession(o: { port: number; hostId: string; device: RemoteDevice }): Promise<RemoteSession> {
  const headers = signedHeaders({ deviceKey: o.device.deviceKey, deviceId: o.device.deviceId, hostId: o.hostId, method: "GET", path: LAN_RPC_PATH });
  const ws = new WebSocket(`ws://127.0.0.1:${o.port}${LAN_RPC_PATH}`, { headers, handshakeTimeout: OPEN_TIMEOUT_MS });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => reject(new Error(`/rpc upgrade refused: ${res.statusCode}`)));
    ws.once("error", reject);
  });
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
  type Listener = { onChunk: (values: unknown[]) => void; onExit: (exit: RemoteExit) => void };
  const listeners = new Map<string, Listener>();
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = raw as { _tag?: string; requestId?: string; values?: unknown[]; exit?: ExitMessage };
      if (m._tag === "Ping") {
        ws.send(JSON.stringify({ _tag: "Pong" }));
        continue;
      }
      const listener = listeners.get(String(m.requestId));
      if (listener === undefined) continue;
      if (m._tag === "Chunk") {
        ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
        listener.onChunk(m.values ?? []);
      } else if (m._tag === "Exit" && m.exit !== undefined) {
        listeners.delete(String(m.requestId));
        listener.onExit(toExit(m.exit));
      }
    }
  });
  // Every request still open when the socket goes ends with a synthetic exit.
  void closed.then(() => {
    for (const [id, l] of listeners) {
      listeners.delete(id);
      l.onExit({ ok: false, tag: "SocketClosed", error: undefined });
    }
  });
  let nextId = 0;
  const send = (tag: string, payload: unknown, listener: Listener): string => {
    const id = String(++nextId);
    listeners.set(id, listener);
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  };
  const interruptId = (id: string) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
  };

  const call = (tag: string, payload: unknown) =>
    new Promise<RemoteExit>((resolve, reject) => {
      let id = "";
      const timer = setTimeout(() => {
        listeners.delete(id);
        reject(new Error(`remote ${tag}: no answer within ${RPC_TIMEOUT_MS} ms`));
      }, RPC_TIMEOUT_MS);
      let done = false;
      const finish = (exit: RemoteExit) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(exit);
      };
      id = send(tag, payload, {
        onChunk: (values) => {
          listeners.delete(id);
          interruptId(id);
          finish({ ok: true, value: values[0] });
        },
        onExit: finish,
      });
    });

  const stream = (tag: string, payload: unknown): RemoteStream => {
    const values: unknown[] = [];
    const waiters = new Set<() => void>();
    let resolveEnd!: (e: RemoteExit & { at: number }) => void;
    const ended = new Promise<RemoteExit & { at: number }>((r) => {
      resolveEnd = r;
    });
    let isEnded = false;
    const id = send(tag, payload, {
      onChunk: (chunk) => {
        values.push(...chunk);
        for (const w of waiters) w();
      },
      onExit: (exit) => {
        isEnded = true;
        resolveEnd({ ...exit, at: Date.now() });
        for (const w of waiters) w();
      },
    });
    const waitFor = (until: (v: unknown[]) => boolean, ms = RPC_TIMEOUT_MS) =>
      new Promise<unknown[]>((resolve, reject) => {
        const check = () => {
          if (until(values)) {
            cleanup();
            resolve(values);
          } else if (isEnded) {
            cleanup();
            void ended.then((e) => reject(new Error(`${tag} ended before the condition held: ${JSON.stringify(e).slice(0, 300)}`)));
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`${tag}: condition not met within ${ms} ms; last value ${JSON.stringify(values.at(-1)).slice(0, 300)}`));
        }, ms);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    return { values, ended, waitFor, interrupt: () => interruptId(id) };
  };

  return { call, stream, close: () => ws.close(), closed };
}
