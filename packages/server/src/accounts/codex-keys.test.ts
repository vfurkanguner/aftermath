import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccountContext, AccountInvalid, DATA_KEY_BYTES } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AgentRegistry } from "../agents/registry.js";
import { makeSealer } from "../auth/sealed.js";
import * as Accounts from "../db/accounts.js";
import { dbLayer } from "../db/client.js";
import { AccountService } from "./account-service.js";
import { CodexKeys, codexKeysLayer } from "./codex-keys.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const KEY = "sk-proj-test-key";
const KINDS: Record<string, "claude" | "codex" | "antigravity"> = {
  "codex-default": "codex",
  "claude-default": "claude",
  "antigravity-default": "antigravity",
};

const withKeys = async (
  sealed: boolean,
  body: (keys: CodexKeys["Service"], source: () => ((a: AccountContext) => Promise<string | null>) | undefined) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-keys-"));
  dirs.push(dir);
  let source: ((a: AccountContext) => Promise<string | null>) | undefined;
  const deps = Layer.mergeAll(
    Layer.succeed(AccountService, {
      get: (id: string) => Effect.succeed({ id, kind: KINDS[id] }),
    } as unknown as AccountService["Service"]),
    Layer.succeed(AgentRegistry, {
      setApiKeySource: (s: typeof source) => {
        source = s;
      },
    } as unknown as AgentRegistry["Service"]),
  );
  const sealer = sealed ? makeSealer(Buffer.alloc(DATA_KEY_BYTES, 7)) : undefined;
  await Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* Effect.gen(function* () {
        return yield* CodexKeys;
      }).pipe(Effect.provide(codexKeysLayer(sealer).pipe(Layer.provide(deps))));
      yield* body(keys, () => source);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const codex: AccountContext = { id: "codex-default", kind: "codex", configDir: null };

describe("CodexKeys: a Codex account's OpenAI API key", () => {
  test("stored sealed, never in clear; the adapter's source opens it; empty clears it", async () => {
    await withKeys(true, (keys, source) =>
      Effect.gen(function* () {
        expect(yield* keys.state("codex-default")).toEqual({ set: false });
        expect(yield* Effect.promise(() => source()!(codex))).toBeNull();
        expect(yield* keys.set("codex-default", `  ${KEY}\n`)).toEqual({ set: true });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ sealed: string }>`SELECT sealed FROM account_api_keys`;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.sealed).not.toContain(KEY);
        expect(yield* Effect.promise(() => source()!(codex))).toBe(KEY);
        expect(yield* keys.set("codex-default", "")).toEqual({ set: false });
        expect(yield* Effect.promise(() => source()!(codex))).toBeNull();
      }),
    );
  });

  test("removing the account deletes its sealed key: a removed account keeps no secret", async () => {
    await withKeys(true, (keys, source) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = new Date().toISOString();
        yield* sql`INSERT INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
          VALUES ('codex-b', 'codex', 'Codex B', NULL, 0, 0, ${now})`;
        KINDS["codex-b"] = "codex";
        yield* keys.set("codex-b", KEY);
        yield* keys.set("codex-default", KEY);
        yield* Accounts.markRemoved("codex-b", now);
        const rows = yield* sql<{ account_id: string }>`SELECT account_id FROM account_api_keys ORDER BY account_id`;
        expect(rows.map((r) => r.account_id)).toEqual(["codex-default"]);
        expect(yield* Effect.promise(() => source()!({ id: "codex-b", kind: "codex", configDir: null }))).toBeNull();
      }),
    );
  });

  test("only a Codex account takes a key; no data key refuses to store one", async () => {
    await withKeys(true, (keys) =>
      Effect.gen(function* () {
        const kind = yield* Effect.flip(keys.set("claude-default", KEY));
        expect(kind).toBeInstanceOf(AccountInvalid);
        expect((kind as AccountInvalid).reason).toBe("kind");
      }),
    );
    await withKeys(false, (keys) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(keys.set("codex-default", KEY));
        expect((error as AccountInvalid).reason).toBe("api-key");
      }),
    );
  });
});

const agy: AccountContext = { id: "antigravity-default", kind: "antigravity", configDir: null };

describe("CodexKeys: an Antigravity account's sign-in", () => {
  test("a Gemini key or a Vertex project is sealed as a whole; the state never carries the key; google clears it", async () => {
    await withKeys(true, (keys, source) =>
      Effect.gen(function* () {
        expect(yield* keys.antigravityState("antigravity-default")).toEqual({ method: "google", project: null, location: null, keySet: false });
        const set = yield* keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: " AIza-test ", project: "", location: "" });
        expect(set).toEqual({ method: "gemini-api-key", project: null, location: null, keySet: true });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ sealed: string }>`SELECT sealed FROM account_api_keys WHERE account_id = 'antigravity-default'`;
        expect(rows[0]?.sealed).not.toContain("AIza");
        expect(JSON.parse((yield* Effect.promise(() => source()!(agy)))!)).toEqual({ method: "gemini-api-key", apiKey: "AIza-test" });

        const vertex = yield* keys.setAntigravity("antigravity-default", { method: "vertex", apiKey: "", project: "my-proj", location: "us-central1" });
        expect(vertex).toEqual({ method: "vertex", project: "my-proj", location: "us-central1", keySet: false });
        expect(yield* keys.antigravityState("antigravity-default")).toEqual(vertex);

        expect((yield* keys.setAntigravity("antigravity-default", { method: "google", apiKey: "", project: "", location: "" })).method).toBe("google");
        expect(yield* Effect.promise(() => source()!(agy))).toBeNull();
      }),
    );
  });

  test("a same-method save with no new key keeps the stored key (a Vertex project change; a Gemini re-save)", async () => {
    await withKeys(true, (keys, source) =>
      Effect.gen(function* () {
        yield* keys.setAntigravity("antigravity-default", { method: "vertex", apiKey: "vk-1", project: "p1", location: "us-central1" });
        const moved = yield* keys.setAntigravity("antigravity-default", { method: "vertex", apiKey: "", project: "p2", location: "global" });
        expect(moved).toEqual({ method: "vertex", project: "p2", location: "global", keySet: true });
        expect(JSON.parse((yield* Effect.promise(() => source()!(agy)))!)).toEqual({ method: "vertex", project: "p2", location: "global", apiKey: "vk-1" });

        // Another method's key is never carried over.
        const gemini = yield* Effect.flip(keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: "", project: "", location: "" }));
        expect(gemini).toBeInstanceOf(AccountInvalid);
        yield* keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: "AIza-1", project: "", location: "" });
        expect(yield* keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: "", project: "", location: "" })).toEqual({
          method: "gemini-api-key",
          project: null,
          location: null,
          keySet: true,
        });
        expect(JSON.parse((yield* Effect.promise(() => source()!(agy)))!)).toEqual({ method: "gemini-api-key", apiKey: "AIza-1" });
      }),
    );
  });

  test("refused: a key-less Gemini sign-in, a bad project, another kind's account, no data key", async () => {
    await withKeys(true, (keys) =>
      Effect.gen(function* () {
        const noKey = yield* Effect.flip(keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: "", project: "", location: "" }));
        expect(noKey).toBeInstanceOf(AccountInvalid);
        const badProject = yield* Effect.flip(keys.setAntigravity("antigravity-default", { method: "vertex", apiKey: "", project: "a b", location: "l" }));
        expect(badProject).toBeInstanceOf(AccountInvalid);
        const kind = yield* Effect.flip(keys.setAntigravity("codex-default", { method: "gemini-api-key", apiKey: "k", project: "", location: "" }));
        expect((kind as AccountInvalid).reason).toBe("kind");
      }),
    );
    await withKeys(false, (keys) =>
      Effect.gen(function* () {
        const unsealed = yield* Effect.flip(keys.setAntigravity("antigravity-default", { method: "gemini-api-key", apiKey: "k", project: "", location: "" }));
        expect((unsealed as AccountInvalid).reason).toBe("api-key");
      }),
    );
  });
});
