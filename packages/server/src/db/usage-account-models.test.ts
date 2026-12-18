import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import { byAccountModel } from "./usage.js";

/** P8c: the usage summary's account × model breakdown (`byAccountModel`). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-account-models-"));
  dirs.push(dir);
  return dir;
};
const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));
const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(text, params));

const turn = (threadId: string, seq: number, projectId: string, accountId: string, atMs: number, models: ReadonlyArray<readonly [string, string, number, number]>) =>
  Effect.gen(function* () {
    const input = models.reduce((s, m) => s + m[2], 0);
    const cost = models.reduce((s, m) => s + m[3], 0);
    yield* sqlRun(
      `INSERT INTO usage_turns (thread_id, seq, turn_id, project_id, agent, model, at_ms, input_tokens, output_tokens, cost_usd, account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [threadId, seq, `${threadId}-${seq}`, projectId, models[0]![0], models[0]![1], atMs, input, cost, accountId],
    );
    for (const [agent, model, tokens, usd] of models) {
      yield* sqlRun(
        `INSERT INTO usage_models (thread_id, seq, model, agent, at_ms, input_tokens, output_tokens, cost_usd, account_id)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [threadId, seq, model, agent, atMs, tokens, usd, accountId],
      );
    }
  });

test("each account lists the models its own turns used, in the range only", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const now = new Date().toISOString();
      yield* sqlRun(
        `INSERT INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at) VALUES ('codex-b', 'codex', 'Codex B', NULL, 0, 0, ?)`,
        [now],
      );
      for (const id of ["T1", "T2"]) {
        yield* sqlRun(
          `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at) VALUES (?, ?, 't', 'claude', 'm', 'auto', ?, ?)`,
          [id, project.id, now, now],
        );
      }
      // Claude's default account: a two-model turn and an Opus turn; one turn before the range.
      yield* turn("T1", 1, project.id, "claude-default", 1_000, [["claude", "opus", 100, 1], ["claude", "haiku", 10, 0.1]]);
      yield* turn("T1", 2, project.id, "claude-default", 1_100, [["claude", "opus", 50, 0.5]]);
      yield* turn("T1", 3, project.id, "claude-default", 10, [["claude", "sonnet", 999, 9]]);
      // The Codex account: its own model only.
      yield* turn("T2", 1, project.id, "codex-b", 1_200, [["codex", "gpt-5", 70, 0.7]]);
      return yield* byAccountModel(500, 2_000);
    }),
  );
  const claude = out.get("claude-default") ?? [];
  expect(claude.map((m) => m.model)).toEqual(["opus", "haiku"]);
  expect(claude[0]!.totals.turns).toBe(2);
  expect(claude[0]!.totals.inputTokens).toBe(150);
  expect(out.get("codex-b")?.map((m) => `${m.agent}:${m.model}`)).toEqual(["codex:gpt-5"]);
});
