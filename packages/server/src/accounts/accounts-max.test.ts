import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNTS_MAX, AccountInvalid, DEFAULT_ANTIGRAVITY_ACCOUNT_ID, DEFAULT_CODEX_ACCOUNT_ID, DEFAULT_MUSE_ACCOUNT_ID } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AgentRegistry } from "../agents/registry.js";
import { dbLayer } from "../db/client.js";
import { AccountService, accountServiceLayer, type AccountServiceConfig } from "./account-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/*
 * Review finding: the seeded Codex default (0074) must not take a place an owner already had.
 * Claude's seeded default counts, as before; `codex-default` does not.
 */
test("ACCOUNTS_MAX: the seeded Codex, Antigravity and Muse defaults take no place; Claude's still does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "accounts-max-"));
  dirs.push(dir);
  const registry = Layer.succeed(AgentRegistry, {
    get: () => ({ accountRecipe: { sharedEntries: [] } }),
    onMcpShare: () => {},
  } as unknown as AgentRegistry["Service"]);
  const config = { dataDir: dir } as unknown as AccountServiceConfig;
  await Effect.runPromise(
    Effect.gen(function* () {
      const accounts = yield* AccountService;
      const seeded = yield* accounts.list();
      expect(seeded.map((a) => a.id)).toContain(DEFAULT_CODEX_ACCOUNT_ID);
      expect(seeded.map((a) => a.id)).toContain(DEFAULT_ANTIGRAVITY_ACCOUNT_ID);
      expect(seeded.map((a) => a.id)).toContain(DEFAULT_MUSE_ACCOUNT_ID);
      // Claude's default + ACCOUNTS_MAX - 1 created: full, with the three seeded defaults beside them.
      for (let i = 1; i < ACCOUNTS_MAX; i++) yield* accounts.create({ kind: "claude", name: `A${i}`, shareSetup: false });
      expect(yield* accounts.list()).toHaveLength(ACCOUNTS_MAX + 3);
      const refused = yield* Effect.flip(accounts.create({ kind: "claude", name: "one more", shareSetup: false }));
      expect(refused).toBeInstanceOf(AccountInvalid);
      expect(refused.reason).toBe("limit");
    }).pipe(Effect.provide(accountServiceLayer(config).pipe(Layer.provide(registry))), Effect.provide(dbLayer(dir)), Effect.scoped),
  );
});
