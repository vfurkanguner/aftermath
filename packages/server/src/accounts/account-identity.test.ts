import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountLabel, accountSignedIn, DEFAULT_CODEX_ACCOUNT_ID, DEFAULT_MUSE_ACCOUNT_ID } from "@aftermath/contracts";
import { Effect, Layer, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AgentRegistry } from "../agents/registry.js";
import { dbLayer } from "../db/client.js";
import { AccountService, accountServiceLayer, type AccountServiceConfig, type AccountServiceShape } from "./account-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The service with agents whose status command is `status`; by default none, so no CLI ever starts. */
const withAccounts = <A>(config: object, run: (accounts: AccountServiceShape) => Effect.Effect<A, unknown>, status: ReadonlyArray<string> | null = null): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "account-identity-"));
  dirs.push(dir);
  const registry = Layer.succeed(AgentRegistry, {
    get: () => ({ accountRecipe: { sharedEntries: [], authArgv: () => status, env: () => ({}) }, closeAccount: () => {} }),
    onMcpShare: () => {},
  } as unknown as AgentRegistry["Service"]);
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* run(yield* AccountService);
    }).pipe(
      Effect.provide(accountServiceLayer({ dataDir: dir, ...config } as unknown as AccountServiceConfig).pipe(Layer.provide(registry))),
      Effect.provide(dbLayer(dir)),
      Effect.scoped,
    ),
  );
};

test("a seeded account the start's check finds no login for is not signed in; a turn that works makes it so", async () => {
  const { before, after } = await withAccounts({}, (accounts) =>
    Effect.gen(function* () {
      yield* accounts.changes.pipe(
        Stream.filter((list) => list.filter((a) => a.status === "unknown").every((a) => a.signedOut === true)),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("5 seconds"),
      );
      const before = yield* accounts.get(DEFAULT_MUSE_ACCOUNT_ID);
      yield* accounts.markStatus(DEFAULT_MUSE_ACCOUNT_ID, "ok");
      return { before, after: yield* accounts.get(DEFAULT_MUSE_ACCOUNT_ID) };
    }),
  );
  expect(before).toMatchObject({ status: "unknown", signedOut: true });
  expect(accountSignedIn(before)).toBe(false);
  expect(after.signedOut).toBeUndefined();
  expect(accountSignedIn(after)).toBe(true);
});

test("an agent that is not installed is told apart from one that answered", async () => {
  const home = process.env.HOME;
  const scratch = mkdtempSync(join(tmpdir(), "account-home-"));
  dirs.push(scratch);
  process.env.HOME = scratch;
  const missing = (testAccountCli: string) =>
    withAccounts({ profile: "dev", testAccountCli }, (accounts) => Effect.map(accounts.checkLogin(DEFAULT_CODEX_ACCOUNT_ID), () => accounts.cliMissing(DEFAULT_CODEX_ACCOUNT_ID)), []);
  try {
    expect(await missing(join(scratch, "codex"))).toBe(true);
    expect(await missing("/usr/bin/true")).toBe(false);
  } finally {
    process.env.HOME = home;
  }
});

test("a usage check's login names the account, unless a sign-in opened while it ran", async () => {
  const [named, stale] = await withAccounts({ profile: "dev", diagnostics: true }, (accounts) =>
    Effect.gen(function* () {
      const id = DEFAULT_CODEX_ACCOUNT_ID;
      yield* accounts.markStatus(id, "ok");
      yield* accounts.identityNote(id)({ email: "a@example.com", plan: "plus" });
      const named = yield* accounts.get(id);
      const note = accounts.identityNote(id);
      yield* accounts.terminalCommand(id, "login");
      yield* note({ email: "a@example.com", plan: "plus" });
      return [named, yield* accounts.get(id)] as const;
    }),
  );
  expect(accountLabel(named)).toBe("a@example.com");
  expect(named.identity?.plan).toBe("plus");
  expect(stale.identity).toBeNull();
});
