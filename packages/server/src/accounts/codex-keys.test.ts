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
const KINDS: Record<string, "claude" | "codex"> = { "codex-default": "codex", "claude-default": "claude" };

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
