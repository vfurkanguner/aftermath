import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { endAllPairings } from "../db/remote.js";
import { revokeAccountRow, revokeDeviceRow } from "../db/remote-accounts.js";
import { captureTransport } from "./apns.js";
import { PushService, pushServiceLayer } from "./push-service.js";

const P8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const sealer = makeSealer(randomBytes(32));
/** A PEM header with no key after it (split so no key-shaped literal sits in the source). */
const KEY_HEADER = "-----BEGIN " + "PRIVATE KEY" + "-----";
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const message = { kind: "approval" as const, hostId: "h", hostName: "Mac", threadId: "t", requestId: "r", title: "x", body: "y", ts: 1 };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** One owner account with two phones (each with a sealed push key), and the push service in capture mode. */
const withPush = (gone: string[], body: (push: typeof PushService.Service, capture: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>) => {
  const capture = tempDir("push-capture-");
  const layer = pushServiceLayer({ sealer, transport: captureTransport(capture, () => gone), bundleId: "ai.example.app" }).pipe(Layer.provideMerge(dbLayer(tempDir("push-db-"))));
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES ('acc', 'owner', 'Owner', ${now})`;
      for (const id of ["d1", "d2"]) {
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, key_alg, device_kind) VALUES (${id}, 'acc', ${id}, 'pub', ${now}, 'p256', 'phone')`;
        yield* sql`INSERT INTO device_push_keys (device_id, key_sealed, created_at) VALUES (${id}, ${sealer.seal(randomBytes(32))}, ${now})`;
      }
      yield* body(yield* PushService, capture);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
};

const count = (table: string, deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM ${sql(table)} WHERE device_id = ${deviceId}`;
    return rows[0]?.n ?? 0;
  });

test("the APNs key is checked, sealed and reported; no key, no push", () =>
  withPush([], (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN_A, "sandbox");
      const [target] = yield* push.targets;
      expect(yield* push.deliver(target!, message)).toBe("no-key");
      const refusal = (keyId: string, teamId: string, p8: string) => Effect.flip(push.setKey(keyId, teamId, p8)).pipe(Effect.map((e) => (e._tag === "ApnsKeyInvalid" ? e.reason : e._tag)));
      expect(yield* refusal("short", "TEAM123456", P8)).toBe("key-id");
      expect(yield* refusal("ABCDE12345", "team", P8)).toBe("team-id");
      expect(yield* refusal("ABCDE12345", "TEAM123456", `${KEY_HEADER}\nxx`)).toBe("p8");
      yield* push.setKey("ABCDE12345", "TEAM123456", P8);
      expect(yield* push.status).toEqual({ configured: true, keyId: "ABCDE12345", teamId: "TEAM123456", bundleId: "ai.example.app", registered: 1, phones: ["d1"], relay: false });
      const sql = yield* SqlClient.SqlClient;
      const stored = yield* sql<{ value: string }>`SELECT value FROM settings WHERE key = 'push.apnsKey'`;
      expect(stored[0]!.value).not.toContain("PRIVATE KEY");
      yield* push.clearKey;
      expect((yield* push.status).configured).toBe(false);
    }),
  ));

test("a delivery is captured and audited (counts only); a 410 deletes that registration", () =>
  withPush([TOKEN_B], (push, capture) =>
    Effect.gen(function* () {
      yield* push.setKey("ABCDE12345", "TEAM123456", P8);
      yield* push.register("d1", TOKEN_A, "production");
      yield* push.register("d2", TOKEN_B, "sandbox");
      const targets = yield* push.targets;
      expect(targets.map((t) => t.deviceId).sort()).toEqual(["d1", "d2"]);
      const outcomes = yield* Effect.forEach(targets, (t) => push.deliver(t, message));
      expect(outcomes.sort()).toEqual(["sent", "token-gone"]);
      expect(readdirSync(capture)).toHaveLength(2);
      expect(yield* count("push_registrations", "d2")).toBe(0);
      expect(yield* count("push_registrations", "d1")).toBe(1);
      const sql = yield* SqlClient.SqlClient;
      const audit = yield* sql<{ detail: string }>`SELECT detail FROM remote_audit WHERE event = 'push' ORDER BY id`;
      expect(audit.map((a) => JSON.parse(a.detail) as unknown)).toEqual([
        { kind: "approval", count: 1, outcome: expect.any(String) },
        { kind: "approval", count: 1, outcome: expect.any(String) },
      ]);
    }),
  ));

test("a token moves with its phone; prefs default on and are the device's own", () =>
  withPush([], (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN_A, "sandbox");
      yield* push.register("d2", TOKEN_A.toUpperCase(), "sandbox");
      expect((yield* push.targets).map((t) => t.deviceId)).toEqual(["d2"]);
      expect(yield* push.prefs("d1")).toEqual({ prefs: { approvals: true, turns: true, cards: true }, registered: false, configured: false, live: { on: true, threads: true, cards: false } });
      yield* push.setPrefs("d2", { approvals: true, turns: false, cards: true });
      expect((yield* push.prefs("d2")).prefs.turns).toBe(false);
      expect((yield* push.targets)[0]!.prefs.turns).toBe(false);
    }),
  ));

test("revoking or unpairing a device deletes its push key and registration; it is never a target again", () =>
  withPush([], (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN_A, "sandbox");
      yield* push.register("d2", TOKEN_B, "sandbox");
      yield* push.setPrefs("d1", { approvals: false, turns: true, cards: true });
      yield* revokeDeviceRow("d1", "revoked");
      expect(yield* count("device_push_keys", "d1")).toBe(0);
      expect(yield* count("push_registrations", "d1")).toBe(0);
      expect(yield* count("push_prefs", "d1")).toBe(0);
      expect((yield* push.targets).map((t) => t.deviceId)).toEqual(["d2"]);
      // A revoked device cannot register again.
      yield* push.register("d1", TOKEN_A, "sandbox");
      expect(yield* count("push_registrations", "d1")).toBe(0);
      // The account revoked: every device of it.
      yield* revokeAccountRow("acc");
      expect(yield* count("device_push_keys", "d2")).toBe(0);
      expect(yield* push.targets).toEqual([]);
    }),
  ));

test("ending every pairing (sign-out, identity reset) clears the push secrets too", () =>
  withPush([], (push) =>
    Effect.gen(function* () {
      yield* push.register("d1", TOKEN_A, "sandbox");
      yield* endAllPairings("identity-reset");
      expect(yield* count("device_push_keys", "d1")).toBe(0);
      expect(yield* count("push_registrations", "d1")).toBe(0);
    }),
  ));
