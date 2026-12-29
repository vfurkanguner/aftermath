import { createHash, createPrivateKey, type KeyObject, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { join } from "node:path";
import {
  APNS_HOSTS,
  APNS_JWT_TTL_MS,
  APNS_PAYLOAD_MAX,
  type Glance,
  LIVE_ATTRIBUTES_TYPE,
  LIVE_TOPIC_SUFFIX,
  PUSH_BODY_MAX,
  PUSH_CATEGORY,
  PUSH_COLLAPSE_ID_CHARS,
  PUSH_COPY,
  PUSH_PLAINTEXT_VERSION,
  PUSH_THREAD_ID_CHARS,
  PUSH_TITLE_MAX,
  type PushEnv,
  type PushKind,
  type PushPlaintext,
} from "@aftermath/contracts";
import { sealPushEnvelope } from "./envelope.js";

/*
 * The APNs side of push (iPhone spec §6.1, §6.3): the provider token (ES256 JWT over the owner's .p8
 * key, made with `node:crypto` and cached ~40 min), the request Apple gets (a fixed placeholder
 * alert, the real text sealed in `e`, hashed collapse and thread ids), and two transports: HTTP/2 to
 * Apple's gateway for the registration's environment, or (`AFTERMATH_TEST_APNS=capture:<dir>`) one
 * JSON file per request, nothing sent. Nothing here logs a token, a key or any text.
 */

export interface ApnsKey {
  readonly keyId: string;
  readonly teamId: string;
  /** The .p8 file's PEM text. */
  readonly p8: string;
}

/** Parses the .p8; throws (without echoing it) unless it is a P-256 private key. */
export const parseP8 = (p8: string): KeyObject => {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: p8.trim(), format: "pem" });
  } catch {
    throw new Error("apns key: not a PEM private key");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("apns key: not P-256");
  return key;
};

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** One provider token: `{ alg: ES256, kid }.{ iss: teamId, iat }`, signed raw r‖s. */
export const makeProviderToken = (key: ApnsKey, nowMs: number): string => {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: key.keyId }));
  const claims = b64url(JSON.stringify({ iss: key.teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  const sig = sign("sha256", Buffer.from(input), { key: parseP8(key.p8), dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
};

/** Reuses a token for `APNS_JWT_TTL_MS` (Apple refuses fresh ones more often than every 20 min). */
export const makeTokenCache = (now: () => number = Date.now) => {
  let held: { readonly keyId: string; readonly teamId: string; readonly token: string; readonly at: number } | undefined;
  return {
    get: (key: ApnsKey): string => {
      const t = now();
      if (held !== undefined && held.keyId === key.keyId && held.teamId === key.teamId && t - held.at < APNS_JWT_TTL_MS) return held.token;
      const token = makeProviderToken(key, t);
      held = { keyId: key.keyId, teamId: key.teamId, token, at: t };
      return token;
    },
    clear: () => {
      held = undefined;
    },
  };
};

const hash = (...parts: readonly string[]) => createHash("sha256").update(parts.join("\u0000")).digest("base64url");

/** `apns-collapse-id`: a resolved approval replaces its own prompt (same device, same request). */
export const collapseIdOf = (deviceId: string, kind: "approval" | "turn" | "card", subject: string): string =>
  hash(deviceId, kind, subject).slice(0, PUSH_COLLAPSE_ID_CHARS);

/** `aps.thread-id`: groups a thread's notifications; Apple sees only a hash. */
export const threadIdOf = (hostId: string, threadId: string): string => hash(hostId, threadId).slice(0, PUSH_THREAD_ID_CHARS);

export interface ApnsRequest {
  readonly env: PushEnv;
  readonly token: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The JSON body, ≤ `APNS_PAYLOAD_MAX` bytes. */
  readonly body: string;
}

export interface PushMessage {
  readonly kind: PushKind;
  readonly hostId: string;
  readonly hostName: string;
  readonly projectName?: string | undefined;
  readonly threadId?: string | undefined;
  readonly threadTitle?: string | undefined;
  readonly cardId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly asks?: "question" | "plan" | undefined;
  readonly title: string;
  readonly body: string;
  readonly ts: number;
  /** What runs now, for the phone's widgets: the first thing to go when the push is too long. */
  readonly glance?: Glance | undefined;
}

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

/** The collapse subject: an approval and its resolution share one; a turn or card has its own. */
const collapseOf = (deviceId: string, m: PushMessage): string | undefined => {
  if (m.kind === "approval" || m.kind === "approval-resolved") return m.requestId === undefined ? undefined : collapseIdOf(deviceId, "approval", m.requestId);
  if (m.kind === "card-stuck") return m.cardId === undefined ? undefined : collapseIdOf(deviceId, "card", m.cardId);
  return m.threadId === undefined ? undefined : collapseIdOf(deviceId, "turn", m.threadId);
};

/**
 * The request for one device: the sealed plaintext, the placeholder alert Apple sees, the headers.
 * The body is cut until the whole payload is under `APNS_PAYLOAD_MAX`.
 */
export const buildApnsRequest = (
  target: { readonly deviceId: string; readonly token: string; readonly env: PushEnv; readonly key: Uint8Array },
  message: PushMessage,
  topic: string,
): ApnsRequest => {
  const approval = message.kind === "approval";
  let body = cut(message.body, PUSH_BODY_MAX);
  const seal = (b: string, glance?: Glance): string => {
    const plain: PushPlaintext = {
      v: PUSH_PLAINTEXT_VERSION,
      kind: message.kind,
      hostId: message.hostId,
      hostName: message.hostName,
      ...(message.projectName === undefined ? {} : { projectName: cut(message.projectName, PUSH_TITLE_MAX) }),
      ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
      ...(message.threadTitle === undefined ? {} : { threadTitle: cut(message.threadTitle, PUSH_TITLE_MAX) }),
      ...(message.cardId === undefined ? {} : { cardId: message.cardId }),
      ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
      ...(message.asks === undefined ? {} : { asks: message.asks }),
      title: cut(message.title, PUSH_TITLE_MAX),
      body: b,
      ts: message.ts,
      ...(glance === undefined ? {} : { glance }),
    };
    const aps: Record<string, unknown> = {
      alert: { title: PUSH_COPY.placeholderTitle, body: message.kind === "approval-resolved" ? PUSH_COPY.answered : PUSH_COPY.placeholderBody },
      "mutable-content": 1,
      category: approval && message.asks === undefined ? PUSH_CATEGORY.approval : PUSH_CATEGORY.turn,
      ...(message.threadId === undefined ? {} : { "thread-id": threadIdOf(message.hostId, message.threadId) }),
      ...(approval ? { "interruption-level": "time-sensitive" } : {}),
    };
    return JSON.stringify({ aps, e: sealPushEnvelope(target.key, target.deviceId, JSON.stringify(plain)) });
  };
  let json = seal(body, message.glance);
  if (message.glance !== undefined && Buffer.byteLength(json) > APNS_PAYLOAD_MAX) json = seal(body);
  while (Buffer.byteLength(json) > APNS_PAYLOAD_MAX && body.length > 0) {
    body = cut(body, Math.floor(body.length * 0.75));
    json = seal(body);
  }
  const collapse = collapseOf(target.deviceId, message);
  return {
    env: target.env,
    token: target.token,
    headers: {
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-priority": approval ? "10" : "5",
      ...(collapse === undefined ? {} : { "apns-collapse-id": collapse }),
    },
    body: json,
  };
};

export interface LiveMessage {
  readonly event: "start" | "update" | "end";
  readonly glance: Glance;
  /** A thread began to wait, or ended: Apple delivers it at once. */
  readonly urgent: boolean;
  /** Epoch ms: past it the phone says it has not heard since. */
  readonly staleAt: number;
  /** When an ended one leaves the lock screen. */
  readonly leaveAt?: number | undefined;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * A Live Activity's push. Apple reads its content, and no extension may rewrite it first: so the
 * content is the sealed glance, which the phone's widget opens as it draws. Threads beyond what fits
 * are left out, the last ones first.
 */
export const buildLiveRequest = (
  target: { readonly deviceId: string; readonly token: string; readonly env: PushEnv; readonly key: Uint8Array },
  message: LiveMessage,
  bundleId: string,
): ApnsRequest => {
  const body = (threads: number): string => {
    const glance = { ...message.glance, threads: message.glance.threads.slice(0, threads) };
    return JSON.stringify({
      aps: {
        timestamp: seconds(glance.at),
        event: message.event,
        "content-state": { e: sealPushEnvelope(target.key, target.deviceId, JSON.stringify(glance)) },
        "stale-date": seconds(message.staleAt),
        ...(message.leaveAt === undefined ? {} : { "dismissal-date": seconds(message.leaveAt) }),
        ...(message.event === "start"
          ? {
              "attributes-type": LIVE_ATTRIBUTES_TYPE,
              attributes: { hostId: glance.hostId },
              "input-push-token": 1,
              alert: { title: PUSH_COPY.placeholderTitle, body: PUSH_COPY.placeholderBody },
            }
          : {}),
      },
    });
  };
  let threads = message.glance.threads.length;
  let json = body(threads);
  while (Buffer.byteLength(json) > APNS_PAYLOAD_MAX && threads > 0) json = body(--threads);
  return {
    env: target.env,
    token: target.token,
    headers: { "apns-topic": `${bundleId}${LIVE_TOPIC_SUFFIX}`, "apns-push-type": "liveactivity", "apns-priority": message.urgent ? "10" : "5" },
    body: json,
  };
};

export interface ApnsAnswer {
  readonly status: number;
  /** Apple's `reason` (`BadDeviceToken`, `Unregistered`, …), when it sent one. */
  readonly reason?: string | undefined;
  /** The auth Worker refused the push itself (403, 429, 503…): Apple never saw it. */
  readonly relayRefused?: boolean | undefined;
}

export interface ApnsTransport {
  readonly send: (request: ApnsRequest, providerToken: string) => Promise<ApnsAnswer>;
  readonly close: () => void;
}

/** A request that got no answer within this long counts as failed. */
const APNS_REQUEST_TIMEOUT_MS = 15_000;

/** HTTP/2 to Apple: one session per gateway, reopened when it closes or errs. */
export const http2Transport = (hosts: Readonly<Record<PushEnv, string>> = APNS_HOSTS): ApnsTransport => {
  const sessions = new Map<PushEnv, ClientHttp2Session>();
  const sessionFor = (env: PushEnv): ClientHttp2Session => {
    const open = sessions.get(env);
    if (open !== undefined && !open.closed && !open.destroyed) return open;
    const session = connect(hosts[env]);
    session.on("error", () => sessions.delete(env));
    session.on("close", () => sessions.delete(env));
    session.unref();
    sessions.set(env, session);
    return session;
  };
  return {
    send: (request, providerToken) =>
      new Promise((resolve) => {
        let session: ClientHttp2Session;
        try {
          session = sessionFor(request.env);
        } catch {
          resolve({ status: 0 });
          return;
        }
        const stream = session.request({
          [constants.HTTP2_HEADER_METHOD]: "POST",
          [constants.HTTP2_HEADER_PATH]: `/3/device/${request.token}`,
          authorization: `bearer ${providerToken}`,
          "content-type": "application/json",
          ...request.headers,
        });
        stream.setTimeout(APNS_REQUEST_TIMEOUT_MS, () => stream.close(constants.NGHTTP2_CANCEL));
        let status = 0;
        const chunks: Buffer[] = [];
        stream.on("response", (headers) => {
          status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 0);
        });
        stream.on("data", (c: Buffer) => chunks.push(c));
        stream.on("error", () => resolve({ status: 0 }));
        stream.on("close", () => {
          let reason: string | undefined;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: unknown };
            reason = typeof parsed.reason === "string" ? parsed.reason : undefined;
          } catch {
            reason = undefined;
          }
          resolve({ status, reason });
        });
        stream.end(request.body);
      }),
    close: () => {
      for (const s of sessions.values()) s.close();
      sessions.clear();
    },
  };
};

/**
 * `AFTERMATH_TEST_APNS=capture:<dir>`: each request as `<dir>/<n>.json` (`env`, `path`, headers,
 * body; the provider token's signature replaced, its header and claims kept), answered 200. A token
 * listed in `<dir>/gone` (one per line) is answered 410, so a test can drive the expiry path.
 */
export const captureTransport = (dir: string, readGone: () => readonly string[] = () => []): ApnsTransport => {
  mkdirSync(dir, { recursive: true });
  let n = 0;
  return {
    send: async (request, providerToken) => {
      n += 1;
      const [h, c] = providerToken.split(".");
      const file = join(dir, `${Date.now()}-${String(n).padStart(6, "0")}.json`);
      writeFileSync(
        file,
        JSON.stringify(
          {
            env: request.env,
            path: `/3/device/${request.token}`,
            headers: { authorization: `bearer ${h}.${c}.<signature>`, ...request.headers },
            body: JSON.parse(request.body) as unknown,
          },
          null,
          2,
        ),
      );
      return readGone().includes(request.token) ? { status: 410, reason: "Unregistered" } : { status: 200 };
    },
    close: () => undefined,
  };
};
