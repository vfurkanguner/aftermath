import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";
import { accountNames, projectsOfCards } from "./remote-grants.js";

/** Cloud 4b (attribution): who made a card (0076) and who started a run, read back with names. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "attribution-rows-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const card = (projectId: string, id: string, rank: string) =>
  ({
    id,
    projectId,
    column: "todo",
    rank,
    title: id,
    description: "",
    agent: "claude",
    model: "m",
    permissionMode: "ask",
    accountId: "claude-default",
  }) as const;

const run = (id: string, cardId: string) =>
  ({
    id,
    cardId,
    kind: "first",
    state: "completed",
    fromColumn: null,
    fromRank: null,
    titleSnapshot: "t",
    descriptionSnapshot: "",
    contentRev: 0,
  }) as const;

const seedAccount = (id: string, name: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES (?, 'person', ?, '2026-01-01T00:00:00Z')`, [id, name]),
  ).pipe(Effect.orDie);

test("0076 is the newest migration, right after 0075", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0075_account_api_keys") + 1]).toBe("0076_card_account_attribution");
});

test("a card made over a remote link records its account; this Mac's own card records none", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const remote = yield* Cards.insert({ ...card(project.id, "remote", "a0"), createdByAccount: { accountId: "r-ada", name: "Ada" } });
      const local = yield* Cards.insert(card(project.id, "local", "a1"));
      const listed = yield* Cards.listByProject(project.id);
      const projects = yield* projectsOfCards(["remote", "local", "missing"]);
      return { remote, local, listed, projects, projectId: project.id };
    }),
  );
  expect(out.remote).toMatchObject({ createdByAccountId: "r-ada", createdByAccountName: "Ada" });
  expect(out.local).toMatchObject({ createdByAccountId: null, createdByAccountName: null });
  expect(out.listed.find((c) => c.id === "remote")).toMatchObject({ createdByAccountId: "r-ada" });
  expect(Object.fromEntries(out.projects)).toEqual({ remote: out.projectId, local: out.projectId });
});

test("a run's starter reads back with the name this host stores; this Mac's runs have none", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Cards.insert(card(project.id, "c", "a0"));
      yield* seedAccount("r-ada", "Ada Lovelace");
      yield* CardRuns.insert({ ...run("by-ada", "c"), caller: "remote-non-owner", starterAccountId: "r-ada" });
      yield* CardRuns.insert({ ...run("by-mac", "c"), caller: "local" });
      // An account this host no longer knows: no name to show, so no attribution.
      yield* CardRuns.insert({ ...run("by-gone", "c"), caller: "remote-non-owner", starterAccountId: "r-gone" });
      const starters = yield* CardRuns.startersOf(["by-ada", "by-mac", "by-gone"]);
      const none = yield* CardRuns.startersOf([]);
      const names = yield* accountNames(["r-ada", "r-ada", "r-gone"]);
      const back = yield* CardRuns.restarted("by-ada");
      return { starters, none, names, back };
    }),
  );
  expect([...out.starters.entries()]).toEqual([["by-ada", { accountId: "r-ada", name: "Ada Lovelace" }]]);
  expect(out.none.size).toBe(0);
  expect([...out.names.entries()]).toEqual([["r-ada", "Ada Lovelace"]]);
  expect(Option.getOrThrow(out.back).starterAccountId).toBe("r-ada");
});
