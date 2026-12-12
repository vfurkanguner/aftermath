import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_KEY_BYTES, SETUP_OUTPUT_TAIL_BYTES } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import { envNameProblem, MASK, maskSecrets, runtimeEnv, tailBytes } from "./environment.js";
import { makeEnvironmentsService, type SetupRequest, type SetupRunner, shellSetupRunner } from "./service.js";

/** Project environments (cloud spec UX 2): migration 0067, the service, the pure helpers. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "environments-"));
  dirs.push(dir);
  return dir;
};

const SECRET = "sk-live-very-secret-value-123";

interface Harness {
  readonly sql: SqlClient.SqlClient;
  readonly projectId: string;
  readonly projectPath: string;
}

const boot = <A>(body: (h: Harness) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = freshDir();
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "p") });
      return yield* body({ sql, projectId: project.id, projectPath: project.path });
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const sealer = () => makeSealer(randomBytes(DATA_KEY_BYTES));

test("0067 is the next migration after 0066", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0066_machines") + 1]).toBe("0067_project_environments");
});

test("a secret is sealed at rest and never returned; Get lists its name only", async () => {
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer(), now: () => 1000 });
      const set = yield* env.set(projectId, { vars: { LOG_LEVEL: "debug" }, secrets: { API_TOKEN: SECRET } });
      const got = yield* env.get(projectId);
      const rows = yield* sql<Record<string, unknown>>`SELECT * FROM project_environments`;
      return { set, got, rows };
    }),
  );
  const raw = JSON.stringify(result.rows);
  expect(raw).toContain("API_TOKEN");
  expect(raw).not.toContain(SECRET);
  expect(JSON.stringify(result.set)).not.toContain(SECRET);
  expect(JSON.stringify(result.got)).not.toContain(SECRET);
  expect(result.got.secrets).toEqual([{ name: "API_TOKEN", updatedAt: 1000 }]);
  expect(result.got.vars).toEqual({ LOG_LEVEL: "debug" });
});

test("a turn gets the vars and the opened secrets; without secrets, the vars only; null removes a secret", async () => {
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer() });
      yield* env.set(projectId, { vars: { LOG_LEVEL: "debug" }, secrets: { API_TOKEN: SECRET, ANTHROPIC_API_KEY: "byok" } });
      const owner = yield* env.turnEnv(projectId, { secrets: true });
      const grantee = yield* env.turnEnv(projectId, { secrets: false });
      yield* env.set(projectId, { secrets: { API_TOKEN: null } });
      const afterRemove = yield* env.turnEnv(projectId, { secrets: true });
      const none = yield* env.turnEnv("no-such-project", { secrets: true });
      return { owner, grantee, afterRemove, none };
    }),
  );
  expect(result.owner).toEqual({ LOG_LEVEL: "debug", API_TOKEN: SECRET, ANTHROPIC_API_KEY: "byok" });
  expect(result.grantee).toEqual({ LOG_LEVEL: "debug" });
  expect(result.afterRemove).toEqual({ LOG_LEVEL: "debug", ANTHROPIC_API_KEY: "byok" });
  expect(result.none).toEqual({});
});

test("a secret on a host without a data key is unavailable; a secret that does not open is left out", async () => {
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const noKey = makeEnvironmentsService({ sql, sealer: undefined });
      const refused = yield* noKey.set(projectId, { secrets: { API_TOKEN: SECRET } }).pipe(Effect.flip);
      yield* makeEnvironmentsService({ sql, sealer: sealer() }).set(projectId, { vars: { A: "1" }, secrets: { API_TOKEN: SECRET } });
      const otherKey = yield* makeEnvironmentsService({ sql, sealer: sealer() }).turnEnv(projectId, { secrets: true });
      return { refused, otherKey };
    }),
  );
  expect(result.refused.reason).toBe("unavailable");
  expect(result.otherKey).toEqual({ A: "1" });
});

test("names: shell, Aftermath and credential names are refused, ANTHROPIC_API_KEY is allowed", () => {
  for (const bad of ["PATH", "HOME", "USER", "SHELL", "AFTERMATH_TOKEN", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "AWS_ACCESS_KEY_ID", "NODE_OPTIONS", "1ABC", "A-B", "", "A B"]) {
    expect(envNameProblem(bad), bad).not.toBeNull();
  }
  for (const good of ["ANTHROPIC_API_KEY", "DATABASE_URL", "_x", "lower_case", "STRIPE_KEY2"]) {
    expect(envNameProblem(good), good).toBeNull();
  }
});

test("the BYOK key is a secret only: refused as a plain var, and never in a grantee's turn", async () => {
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer() });
      const refused = yield* env.set(projectId, { vars: { ANTHROPIC_API_KEY: "sk-owner" } }).pipe(Effect.flip);
      // A row written before vars refused it (or by hand): a grantee's turn still never gets it.
      yield* sql`INSERT INTO project_environments (project_id, setup_script, runtimes_json, vars_json, secrets_sealed_json, last_setup_json, updated_at)
        VALUES (${projectId}, '', '{}', ${JSON.stringify({ ANTHROPIC_API_KEY: "sk-owner", LOG_LEVEL: "debug" })}, '{}', NULL, 1)
        ON CONFLICT (project_id) DO UPDATE SET vars_json = excluded.vars_json`;
      const grantee = yield* env.turnEnv(projectId, { secrets: false });
      return { refused, grantee };
    }),
  );
  expect(JSON.stringify(result.refused)).toContain("vars.ANTHROPIC_API_KEY");
  expect(JSON.stringify(result.refused)).not.toContain("sk-owner");
  expect(result.grantee).toEqual({ LOG_LEVEL: "debug" });
});

test("a refused change writes nothing and names the field, never the value", async () => {
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer() });
      yield* env.set(projectId, { vars: { KEEP: "1" }, runtimes: { node: "22" } });
      const badVar = yield* env.set(projectId, { vars: { PATH: "/evil" } }).pipe(Effect.flip);
      const badSecret = yield* env.set(projectId, { secrets: { AFTERMATH_X: SECRET } }).pipe(Effect.flip);
      const badTool = yield* env.set(projectId, { runtimes: { Node: "22" } }).pipe(Effect.flip);
      const badVersion = yield* env.set(projectId, { runtimes: { node: "22; rm -rf /" } }).pipe(Effect.flip);
      const both = yield* env.set(projectId, { secrets: { KEEP: SECRET } }).pipe(Effect.flip);
      const missing = yield* env.get("no-such-project").pipe(Effect.flip);
      const after = yield* env.get(projectId);
      return { badVar, badSecret, badTool, badVersion, both, missing, after };
    }),
  );
  expect(result.badVar).toMatchObject({ reason: "invalid", detail: "vars.PATH" });
  expect(result.badSecret).toMatchObject({ reason: "invalid", detail: "secrets.AFTERMATH_X" });
  expect(result.badTool).toMatchObject({ reason: "invalid", detail: "runtimes.Node" });
  expect(result.badVersion).toMatchObject({ reason: "invalid", detail: "runtimes.node" });
  expect(result.both).toMatchObject({ reason: "invalid", detail: "secrets.KEEP" });
  expect(JSON.stringify([result.badSecret, result.both])).not.toContain(SECRET);
  expect(result.missing.reason).toBe("not-found");
  expect(result.after.vars).toEqual({ KEEP: "1" });
  expect(result.after.runtimes).toEqual({ node: "22" });
  expect(result.after.secrets).toEqual([]);
});

test("Run setup: the script runs in the project with runtimes, vars and secrets; exit code and masked tail are kept", async () => {
  const seen: SetupRequest[] = [];
  const longOutput = `${"x".repeat(SETUP_OUTPUT_TAIL_BYTES * 2)}\ntoken is ${SECRET}\ndone`;
  const runner: SetupRunner = async (req) => {
    seen.push(req);
    return { exitCode: 3, timedOut: false, output: longOutput };
  };
  let clock = 5000;
  const result = await boot(({ sql, projectId, projectPath }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer(), runner, now: () => (clock += 10), baseEnv: () => ({ PATH: "/usr/bin" }) });
      const empty = yield* env.runSetup(projectId).pipe(Effect.flip);
      yield* env.set(projectId, { setupScript: "pnpm install", runtimes: { node: "22", "python-x": "3.12" }, vars: { A: "1" }, secrets: { API_TOKEN: SECRET } });
      const ran = yield* env.runSetup(projectId);
      const reread = yield* env.get(projectId);
      const rows = yield* sql<{ last: string }>`SELECT last_setup_json AS last FROM project_environments`;
      return { empty, ran, reread, rows, projectPath };
    }),
  );
  expect(result.empty).toMatchObject({ reason: "invalid", detail: "setupScript" });
  expect(seen).toHaveLength(1);
  const req = seen[0];
  expect(req?.cwd).toBe(result.projectPath);
  expect(req?.script).toBe("pnpm install");
  expect(req?.env).toMatchObject({ PATH: "/usr/bin", A: "1", API_TOKEN: SECRET, AFTERMATH_RUNTIME_NODE: "22", AFTERMATH_RUNTIME_PYTHON_X: "3.12" });
  const last = result.ran.lastSetup;
  expect(last?.exitCode).toBe(3);
  expect(last?.timedOut).toBe(false);
  expect(last?.durationMs).toBeGreaterThan(0);
  expect(Buffer.byteLength(last?.outputTail ?? "", "utf8")).toBeLessThanOrEqual(SETUP_OUTPUT_TAIL_BYTES);
  expect(last?.outputTail.endsWith(`token is ${MASK}\ndone`)).toBe(true);
  expect(result.ran.setupRunning).toBe(false);
  expect(result.reread.lastSetup).toEqual(last);
  expect(result.rows[0]?.last).not.toContain(SECRET);
});

test("a second Run setup while one runs is refused", async () => {
  let release: () => void = () => {};
  const runner: SetupRunner = () => new Promise((resolve) => (release = () => resolve({ exitCode: 0, timedOut: false, output: "" })));
  const result = await boot(({ sql, projectId }) =>
    Effect.gen(function* () {
      const env = makeEnvironmentsService({ sql, sealer: sealer(), runner, baseEnv: () => ({}) });
      yield* env.set(projectId, { setupScript: "sleep 1" });
      const first = yield* Effect.forkChild(env.runSetup(projectId));
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
      const running = yield* env.get(projectId);
      const second = yield* env.runSetup(projectId).pipe(Effect.flip);
      release();
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
      const done = yield* env.get(projectId);
      return { running, second, done, first };
    }),
  );
  expect(result.running.setupRunning).toBe(true);
  expect(result.second.reason).toBe("running");
  expect(result.done.setupRunning).toBe(false);
  expect(result.done.lastSetup?.exitCode).toBe(0);
});

test("the shell runner reports the exit code and output, and kills a run past its time", async () => {
  const cwd = freshDir();
  const ok = await shellSetupRunner({ cwd, script: 'echo "hello $GREETING"; echo err >&2; exit 2', env: { PATH: "/usr/bin:/bin", GREETING: "there" }, timeoutMs: 10_000 });
  expect(ok.exitCode).toBe(2);
  expect(ok.timedOut).toBe(false);
  expect(ok.output).toContain("hello there");
  expect(ok.output).toContain("err");
  const slow = await shellSetupRunner({ cwd, script: "sleep 5", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 100 });
  expect(slow.timedOut).toBe(true);
  expect(slow.exitCode).toBeNull();
});

test("helpers: runtime env names, masking, and a byte tail that starts on a character", () => {
  expect(runtimeEnv({ node: "22", "go-lang": "1.22" })).toEqual({ AFTERMATH_RUNTIME_NODE: "22", AFTERMATH_RUNTIME_GO_LANG: "1.22" });
  expect(maskSecrets("a abcd abcdef", ["abcdef", "abcd", "a"])).toBe(`a ${MASK} ${MASK}`);
  expect(tailBytes("héllo", 4)).toBe("llo");
  expect(tailBytes("short", 100)).toBe("short");
});
