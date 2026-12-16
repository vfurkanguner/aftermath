import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IOS_BUNDLE_ID_DEFAULT, PUSH_KINDS } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { makeAccountClient, type PushSend } from "../auth/account-client.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { contentFree } from "../../../../infra/auth-worker/src/push-payload.js";
import { buildApnsRequest, captureTransport } from "./apns.js";
import { type PushRelay, PushService, pushServiceLayer } from "./push-service.js";

/*
 * Push through the auth Worker (AFT-552), the Mac's side: signed in, a production registration's
 * push goes to `/push/send` (never to Apple directly, never with a key here); the Worker's 410 drops
 * the registration; signed out, owner mode sends with the pasted key; a sandbox registration and a
 * fork's bundle id stay on the owner's key.
 */

const P8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const sealer = makeSealer(randomBytes(32));
const TOKEN = "c".repeat(64);
const message = { kind: "approval" as const, hostId: "host-ada-mac", hostName: "Mac", threadId: "t", requestId: "r", title: "secret title", body: "secret body", ts: 1 };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** A fake Worker: what it was handed, and what it answers next. */
const fakeRelay = () => {
  const state = { signedIn: true, sent: [] as PushSend[], answers: [] as ({ status: number; reason?: string; relayRefused?: boolean } | undefined)[] };
  const relay: PushRelay = {
    ready: Effect.sync(() => state.signedIn),
    send: (push) =>
      Effect.sync(() => {
        if (!state.signedIn) return undefined;
        state.sent.push(push);
        return state.answers.length > 0 ? state.answers.shift() : { status: 200 };
      }),
  };
  return { relay, state };
};

const withPush = (
  opts: { relay: PushRelay; bundleId?: string },
  body: (push: typeof PushService.Service, capture: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) => {
  const capture = tempDir("push-relay-capture-");
  const layer = pushServiceLayer({ sealer, transport: captureTransport(capture), bundleId: opts.bundleId ?? IOS_BUNDLE_ID_DEFAULT, relay: opts.relay }).pipe(
    Layer.provideMerge(dbLayer(tempDir("push-relay-db-"))),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES ('acc', 'owner', 'Owner', ${now})`;
      yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, key_alg, device_kind) VALUES ('d1', 'acc', 'd1', 'pub', ${now}, 'p256', 'phone')`;
      yield* sql`INSERT INTO device_push_keys (device_id, key_sealed, created_at) VALUES ('d1', ${sealer.seal(randomBytes(32))}, ${now})`;
      yield* body(yield* PushService, capture);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
};

const registered = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM push_registrations WHERE device_id = 'd1'`;
  return rows[0]?.n ?? 0;
});

test("signed in: the push goes through the Worker with no key here, sealed, and nothing reaches Apple directly", () => {
  const { relay, state } = fakeRelay();
  return withPush({ relay }, (push, capture) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN, "production");
      expect(yield* push.status).toMatchObject({ configured: false, keyId: null, relay: true });
      expect((yield* push.prefs("d1")).configured).toBe(true);
      const [target] = yield* push.targets;
      expect(yield* push.deliver(target!, message)).toBe("sent");
      expect(state.sent).toHaveLength(1);
      const sent = state.sent[0]!;
      expect(sent).toMatchObject({ hostId: "host-ada-mac", token: TOKEN, priority: 10 });
      expect(typeof sent.collapseId).toBe("string");
      // Content-free for the Worker and Apple: a placeholder alert and the sealed envelope.
      expect(sent.payload).not.toContain("secret");
      const parsed = JSON.parse(sent.payload) as { aps: { alert: unknown }; e: unknown };
      expect(typeof parsed.e).toBe("string");
      expect(readdirSync(capture)).toEqual([]);
    }),
  );
});

test("the Worker's 410 removes the registration; a refusal (a stranger's token) is a failed push", () => {
  const { relay, state } = fakeRelay();
  return withPush({ relay }, (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN, "production");
      const [target] = yield* push.targets;
      state.answers.push({ status: 403, relayRefused: true });
      expect(yield* push.deliver(target!, message)).toBe("failed");
      expect(yield* registered).toBe(1);
      state.answers.push({ status: 410, reason: "Unregistered" });
      expect(yield* push.deliver(target!, message)).toBe("token-gone");
      expect(yield* registered).toBe(0);
    }),
  );
});

test("owner mode: signed out, the pasted key sends directly; a sandbox registration stays on the key", () => {
  const { relay, state } = fakeRelay();
  state.signedIn = false;
  return withPush({ relay }, (push, capture) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN, "production");
      const [target] = yield* push.targets;
      expect(yield* push.deliver(target!, message)).toBe("no-key");
      expect((yield* push.status).configured).toBe(false);
      yield* push.setKey("ABCDE12345", "TEAM123456", P8);
      expect(yield* push.deliver(target!, message)).toBe("sent");
      expect(readdirSync(capture)).toHaveLength(1);

      state.signedIn = true;
      yield* push.register("d1", TOKEN, "sandbox");
      const [sandbox] = yield* push.targets;
      expect(yield* push.deliver(sandbox!, message)).toBe("sent");
      expect(readdirSync(capture)).toHaveLength(2);
      expect(state.sent).toHaveLength(0);
    }),
  );
});

test("owner mode stays whole when signed in: a Worker refusal (phone not registered there) falls back to the pasted key", () => {
  const { relay, state } = fakeRelay();
  return withPush({ relay }, (push, capture) =>
    Effect.gen(function* () {
      yield* push.setKey("ABCDE12345", "TEAM123456", P8);
      yield* push.register("d1", TOKEN, "production");
      const [target] = yield* push.targets;
      for (const status of [403, 429, 503]) state.answers.push({ status, relayRefused: true });
      for (let i = 0; i < 3; i++) expect(yield* push.deliver(target!, message)).toBe("sent");
      expect(state.sent).toHaveLength(3);
      expect(readdirSync(capture)).toHaveLength(3);
      expect(yield* registered).toBe(1);
      // Apple's own answer through the Worker is final: no second send with the key.
      state.answers.push({ status: 410, reason: "Unregistered" });
      expect(yield* push.deliver(target!, message)).toBe("token-gone");
      expect(readdirSync(capture)).toHaveLength(3);
    }),
  );
});

test("a phone's prefs say whether it is reachable: signed in reaches a production phone, not a sandbox one", () => {
  const { relay } = fakeRelay();
  return withPush({ relay }, (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN, "sandbox");
      expect((yield* push.prefs("d1")).configured).toBe(false);
      expect(yield* push.status).toMatchObject({ configured: false, relay: true });
      yield* push.register("d1", TOKEN, "production");
      expect((yield* push.prefs("d1")).configured).toBe(true);
    }),
  );
});

test("a fork's bundle id never uses the Worker (its topic needs its own key)", () => {
  const { relay, state } = fakeRelay();
  return withPush({ relay, bundleId: "ai.example.fork" }, (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN, "production");
      const [target] = yield* push.targets;
      expect(yield* push.deliver(target!, message)).toBe("no-key");
      expect((yield* push.status).relay).toBe(false);
      expect(state.sent).toHaveLength(0);
    }),
  );
});

test("the account client posts to /push/send with its access token and reads Apple's answer", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let refresh: string | null = "refresh-1";
  const client = makeAccountClient({
    authUrl: "https://auth.example.test",
    tokens: { get: () => refresh, set: (t: string | null) => void (refresh = t) },
    log: () => undefined,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ token_endpoint: "https://auth.example.test/token", revocation_endpoint: "https://auth.example.test/revoke" });
      if (url.endsWith("/token")) return Response.json({ access_token: "access-1", refresh_token: "refresh-2", expires_in: 3600 });
      if (url.endsWith("/push/send")) return calls.filter((c) => c.url.endsWith("/push/send")).length > 1 ? Response.json({ error: "forbidden" }, { status: 403 }) : Response.json({ status: 410, reason: "Unregistered" });
      return new Response(null, { status: 404 });
    },
  } as Parameters<typeof makeAccountClient>[0]);
  const push: PushSend = { hostId: "host-ada-mac", token: TOKEN, priority: 10, payload: "{\"aps\":{}}" };
  expect(await client.pushSend(push)).toEqual({ status: 410, reason: "Unregistered" });
  const sent = calls.find((c) => c.url === "https://auth.example.test/push/send")!;
  expect((sent.init.headers as Record<string, string>).authorization).toBe("Bearer access-1");
  expect(JSON.parse(String(sent.init.body))).toEqual(push);
  // The Worker's own refusal is marked, so the push service can fall back to the owner's key.
  expect(await client.pushSend(push)).toEqual({ status: 403, relayRefused: true });
});

test("every request the Mac builds passes the Worker's content-free check (placeholder alert, sealed envelope)", () => {
  const key = new Uint8Array(randomBytes(32));
  const kinds = [...PUSH_KINDS.map((kind) => ({ kind })), { kind: "approval" as const, asks: "plan" as const }];
  for (const k of kinds) {
    const m = { ...message, ...k, body: "x".repeat(5000) } as typeof message;
    const request = buildApnsRequest({ deviceId: "d1", token: TOKEN, env: "production", key }, m, IOS_BUNDLE_ID_DEFAULT);
    expect(contentFree(request.body)).toBe(true);
  }
});
