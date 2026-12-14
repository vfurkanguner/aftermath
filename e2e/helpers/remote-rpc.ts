import type { KeyObject } from "node:crypto";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import WebSocket from "ws";
import { initiate, noisePrologue } from "../../packages/server/src/remote/noise-duplex";
import { noisePubBytes, noiseStaticOf, signBinding } from "../../packages/server/src/remote/noise-keys";
import { signedHeaders } from "./remote-signer";

/*
 * Phase 14, Task 9: a paired device's RPC socket to a host's LAN listener, from this process (the
 * client link of Task 7 does the same through a client's own server). The upgrade to `/rpc` is
 * signed with the device key (`signedHeaders`); after that it is the Effect RPC JSON protocol the
 * renderer speaks (`Request`, `Chunk` + `Ack`, `Exit`, `Interrupt`, `Ping`/`Pong`). Several calls
 * and streams share one socket, as the renderer's do.
 */

export const LAN_RPC_PATH = "/rpc";
/** The Noise spec's static registration (contracts' `NOISE_KEY_PATH`). */
const NOISE_KEY_PATH = "/noise-key";
const HTTP_OK = 200;
/** How `initiate` reports the host destroying the socket during the handshake (its refusal of a static). */
const HOST_DROPPED = /^closed during the handshake$|ECONNRESET|EPIPE/;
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

const upgradeRefused = (status: number | undefined) => new Error(`/rpc upgrade refused: ${status}`);

/** Opens the signed `/rpc` WebSocket, over `createConnection`'s duplex when given (Noise), else plain TCP. */
const openRpc = (o: { port: number; hostId: string; device: RemoteDevice }, createConnection?: () => Duplex): Promise<WebSocket> => {
  const headers = signedHeaders({ deviceKey: o.device.deviceKey, deviceId: o.device.deviceId, hostId: o.hostId, method: "GET", path: LAN_RPC_PATH });
  const ws = new WebSocket(`ws://127.0.0.1:${o.port}${LAN_RPC_PATH}`, {
    headers,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    ...(createConnection === undefined ? {} : { createConnection: createConnection as never }),
  });
  return new Promise<WebSocket>((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => {
      ws.terminate();
      reject(upgradeRefused(res.statusCode));
    });
    ws.once("error", reject);
  });
};

/** A signed `POST /noise-key` with this device's static binding: the host's static, or the refusal's status. */
const registerNoise = (o: { port: number; hostId: string; device: RemoteDevice }, pub: Buffer): Promise<{ status: number; hostPub?: Buffer }> =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify(signBinding(o.device.deviceKey, o.device.deviceId, pub));
    const headers = signedHeaders({ deviceKey: o.device.deviceKey, deviceId: o.device.deviceId, hostId: o.hostId, method: "POST", path: NOISE_KEY_PATH });
    const req = request(
      {
        host: "127.0.0.1",
        port: o.port,
        path: NOISE_KEY_PATH,
        method: "POST",
        agent: false,
        timeout: OPEN_TIMEOUT_MS,
        headers: { ...headers, connection: "close", "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status !== HTTP_OK) return resolve({ status });
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { pub?: unknown };
          const hostPub = noisePubBytes(parsed.pub);
          resolve(hostPub === undefined ? { status: 0 } : { status, hostPub });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${NOISE_KEY_PATH}: no answer within ${OPEN_TIMEOUT_MS} ms`)));
    req.on("error", reject);
    req.end(body);
  });

/**
 * A Mac's `/rpc`, as its client link opens it (Noise spec, "Client"): the device's static registered
 * with a signed plaintext `POST /noise-key`, then the signed upgrade inside a Noise IK session over a
 * fresh TCP connection. A Mac never gets plaintext app traffic, so this is the only way in for one.
 */
const openNoiseRpc = async (o: { port: number; hostId: string; device: RemoteDevice }): Promise<WebSocket> => {
  const noise = await noiseConnection(o);
  if ("refused" in noise) throw new Error(`/rpc upgrade refused: ${noise.refused}${noise.why === undefined ? "" : ` (Noise handshake: ${noise.why})`}`);
  return openRpc(o, () => noise.duplex);
};

/**
 * A fresh Noise IK connection to the host as `o.device` (its static registered first, idempotent):
 * the duplex, or the refusal: the registration's status (a refused device), or 401 when the host
 * dropped the handshake (how it refuses an unknown or revoked static). Any other handshake failure
 * (a timeout, a bad answer, a wrong key) is a broken Noise path and throws, never mistaken for an
 * expected 401.
 */
const noiseConnection = async (o: { port: number; hostId: string; device: RemoteDevice }): Promise<{ duplex: Duplex } | { refused: number; why?: string }> => {
  const noiseStatic = noiseStaticOf(o.device.deviceKey);
  const registered = await registerNoise(o, noiseStatic.publicKey);
  if (registered.hostPub === undefined) return { refused: registered.status };
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port: o.port });
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  try {
    return { duplex: await initiate(socket, { prologue: noisePrologue(o.hostId), s: noiseStatic, rs: registered.hostPub, timeoutMs: OPEN_TIMEOUT_MS }) };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (HOST_DROPPED.test(why)) return { refused: 401, why };
    throw new Error(`/rpc over Noise failed: ${why}`, { cause: e });
  }
};

/**
 * One request with the given (signed) `headers`, sent as a Mac sends it: inside Noise (a Mac's
 * plaintext signed request is always a bare 401). Its status and body; a refused device answers the
 * refusal's status with an empty body. The headers go over the wire once, so a replay test can send
 * the same headers twice.
 */
export async function noiseRequest(
  o: { port: number; hostId: string; device: RemoteDevice },
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Buffer }> {
  const noise = await noiseConnection(o);
  if ("refused" in noise) return { status: noise.refused, body: Buffer.alloc(0) };
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: o.port, path, method: "GET", headers: { ...headers, connection: "close" }, createConnection: (() => noise.duplex) as never, timeout: OPEN_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${path} over Noise: no answer within ${OPEN_TIMEOUT_MS} ms`)));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Opens a signed `/rpc` socket on the host's LAN port (loopback in tests). A phone (no registered
 * static) gets it in plaintext; a Mac's plaintext upgrade is a bare 401 (Noise spec, "the LAN guard
 * refuses a Mac's signed plaintext"), so an Ed25519 device then goes in as the Mac link does: its
 * static registered, the upgrade inside Noise. Rejects with the refusal's status when the host
 * refuses both (a bare 401 for an unsigned, unknown or revoked device).
 */
export async function remoteSession(o: { port: number; hostId: string; device: RemoteDevice }): Promise<RemoteSession> {
  let ws: WebSocket;
  try {
    ws = await openRpc(o);
  } catch (e) {
    const refused401 = e instanceof Error && e.message === upgradeRefused(401).message;
    if (!refused401 || o.device.deviceKey.asymmetricKeyType !== "ed25519") throw e;
    ws = await openNoiseRpc(o);
  }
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
