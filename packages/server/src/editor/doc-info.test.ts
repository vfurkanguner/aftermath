import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { editedBy, linkedCards, parseLastCommit } from "./doc-info.js";

/** Docs (P8c): a page's last editor (git) and the cards that name it. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fresh = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "doc-info-")));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@x.dev", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@x.dev" },
  });

test("parseLastCommit reads `%an\\0%at`, and nothing as null", () => {
  expect(parseLastCommit("Claude\u00001700000000\n")).toEqual({ name: "Claude", at: 1_700_000_000_000 });
  expect(parseLastCommit("")).toBeNull();
  expect(parseLastCommit("x\u0000nope")).toBeNull();
});

test("the last commit's author edited a page; a page with changes not committed was edited here", async () => {
  const repo = fresh();
  git(repo, "init", "-q");
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs", "a.md"), "# A\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "a");
  const abs = join(repo, "docs", "a.md");
  const committed = await Effect.runPromise(editedBy(repo, "docs/a.md", abs, true));
  expect(committed).toMatchObject({ name: "Ada", uncommitted: false });
  writeFileSync(abs, "# A, changed\n");
  const changed = await Effect.runPromise(editedBy(repo, "docs/a.md", abs, true));
  expect(changed).toMatchObject({ name: null, uncommitted: true });
  // Not a repository git may be asked about: unknown.
  expect(await Effect.runPromise(editedBy(repo, "docs/a.md", abs, false))).toBeNull();
});

test("linked cards are the project's cards naming the page's path", async () => {
  const dir = fresh();
  const cards = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const other = yield* Projects.insertOrGet({ name: "q", path: join(dir, "other") });
      const now = new Date().toISOString();
      const card = (id: string, projectId: string, title: string, description: string, rank: string) =>
        sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
          VALUES (${id}, ${projectId}, 'todo', ${rank}, ${title}, ${description}, 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
      yield* card("c1", project.id, "Board server", "See docs/board-server.md for the flow", "a");
      yield* card("c2", project.id, "Update docs/board-server.md", "", "b");
      yield* card("c3", project.id, "Unrelated", "docs/other.md", "c");
      yield* card("c4", other.id, "Other project", "docs/board-server.md", "d");
      return yield* linkedCards(project.id, "docs/board-server.md");
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
  expect(cards.map((c) => c.cardId).sort()).toEqual(["c1", "c2"]);
  expect(cards[0]).toMatchObject({ column: "todo" });
});
