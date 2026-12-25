import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditorTarget } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import type { LiveRun } from "../kanban/engine.js";
import { gitTest as test } from "../test-support/git-test.js";
import { buildEditorHandlers, type EditorEngine, type EditorOptions } from "./editor.js";

/*
 * The Editor's handlers on a real database and real repositories, with a stand-in engine: targets
 * (the chat's worktree is current), `.gitignore` and the hidden folders, git marks, a card
 * worktree refusing writes while its card runs, and an owner save in a Review card's worktree
 * having the card reviewed again.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

type Fixture = { repo: string; worktree: string; projectId: string };

const fixture = (column: Cards.CardRow["column"]) =>
  Effect.gen(function* () {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "editor-handlers-")));
    dirs.push(dir);
    const repo = join(dir, "proj");
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "dist/\n*.log\n");
    writeFileSync(join(repo, "src", "a.ts"), "one\n");
    writeFileSync(join(repo, "src", "b.ts"), "bee\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const worktree = join(repo, ".aftermath", "worktrees", "t");
    git(repo, "worktree", "add", "-q", "-b", "aftermath/t", worktree);
    const project = yield* Projects.insertOrGet({ name: "p", path: repo });
    yield* Cards.insert({
      id: "card-1",
      projectId: project.id,
      column,
      rank: "a0",
      title: "Card one",
      description: "",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    yield* Worktrees.insert({
      id: "wt-1",
      projectId: project.id,
      cardId: "card-1",
      threadId: null,
      path: worktree,
      branch: "aftermath/t",
      baseRef: "refs/heads/main",
      baseSha: out(repo, "rev-parse", "HEAD"),
      baseDirty: false,
      state: "active",
    });
    return { repo, worktree, projectId: project.id } satisfies Fixture;
  });

const fakeEngine = () => {
  const live = new Set<string>();
  const calls: string[] = [];
  const engine: EditorEngine = {
    withGit: (_projectId, effect) => effect,
    liveRunOf: (cardId) => (live.has(cardId) ? ({} as LiveRun) : undefined),
    suiteRunningOf: () => false,
    changed: () => Effect.sync(() => void calls.push("changed")),
    resume: ((cardId: string) => Effect.sync(() => (calls.push(`resume:${cardId}`), null))) as EditorEngine["resume"],
    move: ((p: { cardId: string; toColumn: string }) =>
      Effect.sync(() => (calls.push(`move:${p.cardId}:${p.toColumn}`), null))) as EditorEngine["move"],
  };
  return { engine, live, calls };
};

const run = <A>(
  column: Cards.CardRow["column"],
  body: (f: Fixture, h: ReturnType<typeof buildEditorHandlers>, e: ReturnType<typeof fakeEngine>) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
  opts: EditorOptions = {},
) => {
  const dataDir = mkdtempSync(join(tmpdir(), "editor-handlers-db-"));
  dirs.push(dataDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const f = yield* fixture(column);
      const sql = yield* SqlClient.SqlClient;
      const e = fakeEngine();
      return yield* body(f, buildEditorHandlers(sql, e.engine, { noRipgrep: true, ...opts }), e);
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
  );
};

const PROJECT: EditorTarget = { kind: "project" };
const CARD: EditorTarget = { kind: "worktree", worktreeId: "wt-1" };
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "success");

test("targets: the project root and the card's worktree; listing respects .gitignore and hides .git and .aftermath", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      const targets = yield* h.EditorTargets({ projectId: f.projectId });
      expect(targets.current).toEqual(PROJECT);
      expect(targets.targets.map((t) => [t.label, t.cardId, t.running])).toEqual([
        ["Project root", null, false],
        ["Card one", "card-1", false],
      ]);
      mkdirSync(join(f.repo, "dist"));
      writeFileSync(join(f.repo, "dist", "out.js"), "x");
      writeFileSync(join(f.repo, "debug.log"), "x");
      mkdirSync(join(f.repo, "node_modules"));
      const top = yield* h.EditorListDir({ projectId: f.projectId, target: PROJECT, path: "" });
      expect(top.entries.map((e) => e.name)).toEqual(["src", ".gitignore"]);
      const files = yield* h.EditorListFiles({ projectId: f.projectId, target: PROJECT });
      expect([...files.paths].sort()).toEqual([".gitignore", "src/a.ts", "src/b.ts"]);
      // The project root never reaches into a card's worktree.
      const exit = yield* Effect.exit(h.EditorReadFile({ projectId: f.projectId, target: PROJECT, path: ".aftermath/worktrees/t/src/a.ts" }));
      expect(failure(exit)).toContain("bad-path");
    }),
  );
});

test("a PDF and a spreadsheet are read whole; no other file is, nor one outside", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      const read = (path: string) => h.EditorReadBytes({ projectId: f.projectId, target: PROJECT, path });
      writeFileSync(join(f.repo, "lease.PDF"), Uint8Array.of(37, 80, 0, 255));
      expect([...(yield* read("lease.PDF")).bytes]).toEqual([37, 80, 0, 255]);
      expect(failure(yield* Effect.exit(read("src/a.ts")))).toContain("not one the editor shows");
      expect(failure(yield* Effect.exit(read("gone.xlsx")))).toContain("not-found");
      expect(failure(yield* Effect.exit(read("../x.pdf")))).toContain("bad-path");
      symlinkSync("/etc/hostname", join(f.repo, "out.pdf"));
      expect(failure(yield* Effect.exit(read("out.pdf")))).toContain("bad-path");
    }),
  );
});

test("git marks: modified, untracked, deleted", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      writeFileSync(join(f.repo, "src", "a.ts"), "two\n");
      writeFileSync(join(f.repo, "src", "new.ts"), "n\n");
      rmSync(join(f.repo, "src", "b.ts"));
      const status = yield* h.EditorGitStatus({ projectId: f.projectId, target: PROJECT });
      expect(status.git).toBe(true);
      expect([...status.entries].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: "src/a.ts", mark: "modified" },
        { path: "src/b.ts", mark: "deleted" },
        { path: "src/new.ts", mark: "untracked" },
      ]);
    }),
  );
});

test("a card worktree refuses writes while its card runs; reads still work", async () => {
  await run("in_progress", (f, h, e) =>
    Effect.gen(function* () {
      e.live.add("card-1");
      const file = yield* h.EditorReadFile({ projectId: f.projectId, target: CARD, path: "src/a.ts" });
      if (file.kind !== "text") throw new Error(file.kind);
      const exit = yield* Effect.exit(h.EditorWriteFile({ projectId: f.projectId, target: CARD, path: "src/a.ts", content: "mine\n", ifMatch: file.etag }));
      expect(failure(exit)).toContain("agent-running");
      expect(failure(exit)).toContain("An agent is running on this card — stop it to edit");
      expect(readFileSync(join(f.worktree, "src", "a.ts"), "utf8")).toBe("one\n");
      for (const op of [
        h.EditorCreate({ projectId: f.projectId, target: CARD, path: "src/x.ts", kind: "file" }),
        h.EditorRename({ projectId: f.projectId, target: CARD, from: "src/a.ts", to: "src/z.ts" }),
        h.EditorDelete({ projectId: f.projectId, target: CARD, path: "src/a.ts" }),
      ]) {
        expect(failure(yield* Effect.exit(op))).toContain("agent-running");
      }
      expect((yield* h.EditorTargets({ projectId: f.projectId })).targets[1]?.running).toBe(true);
      expect(e.calls).toEqual([]);
    }),
  );
});

test("owner saves in a Review card's worktree: written; the card's review runs again once, after they stop", async () => {
  await run(
    "review",
    (f, h, e) =>
    Effect.gen(function* () {
      const file = yield* h.EditorReadFile({ projectId: f.projectId, target: CARD, path: "src/a.ts" });
      if (file.kind !== "text") throw new Error(file.kind);
      const saved = yield* h.EditorWriteFile({ projectId: f.projectId, target: CARD, path: "src/a.ts", content: "owner\n", ifMatch: file.etag });
      expect(saved.etag).not.toBe(file.etag);
      expect(readFileSync(join(f.worktree, "src", "a.ts"), "utf8")).toBe("owner\n");
      // No review yet: a second save right after is not refused by a review run.
      expect(e.calls).toEqual(["changed"]);
      const again = yield* h.EditorWriteFile({ projectId: f.projectId, target: CARD, path: "src/a.ts", content: "owner 2\n", ifMatch: saved.etag });
      expect(e.calls).toEqual(["changed", "changed"]);
      yield* Effect.sleep(400);
      expect(e.calls).toEqual(["changed", "changed", "resume:card-1"]);
      void again;
      // A stale etag: conflict, nothing written.
      const stale = yield* Effect.exit(h.EditorWriteFile({ projectId: f.projectId, target: CARD, path: "src/a.ts", content: "again\n", ifMatch: file.etag }));
      expect(failure(stale)).toContain("conflict");
    }),
    { reviewQuietMs: 150 },
  );
});

test("project search (scan fallback) finds matches with line and column; Reveal goes through the host's open", async () => {
  const opened: string[][] = [];
  await run(
    "review",
    (f, h) =>
      Effect.gen(function* () {
        const result = yield* h.EditorSearch({ projectId: f.projectId, target: PROJECT, query: "bee", regex: false, caseSensitive: false });
        expect(result.matches).toEqual([{ path: "src/b.ts", line: 1, column: 1, text: "bee" }]);
        yield* h.EditorReveal({ projectId: f.projectId, target: PROJECT, path: "src/b.ts" });
        expect(opened).toEqual([["-R", join(f.repo, "src", "b.ts")]]);
        const bad = yield* Effect.exit(h.EditorSearch({ projectId: f.projectId, target: PROJECT, query: "[", regex: true, caseSensitive: false }));
        expect(failure(bad)).toContain("bad-query");
      }),
    { onOpen: (args) => void opened.push([...args]) },
  );
});

test("chat paths: inspected from the project root, opened or revealed through the host's open; a script is only revealed", async () => {
  const opened: string[][] = [];
  await run(
    "review",
    (f, h) =>
      Effect.gen(function* () {
        writeFileSync(join(f.repo, "run.sh"), "echo hi\n");
        const scope = { projectId: f.projectId, threadId: null };
        const infos = yield* h.EditorInspectPaths({ ...scope, paths: ["src/a.ts", join(f.repo, "src"), "src/none.ts", "run.sh"] });
        expect(infos).toEqual([
          { path: "src/a.ts", kind: "file", openable: true, editorPath: "src/a.ts" },
          { path: join(f.repo, "src"), kind: "dir", openable: true, editorPath: null },
          { path: "src/none.ts", kind: null, openable: false, editorPath: null },
          { path: "run.sh", kind: "file", openable: false, editorPath: "run.sh" },
        ]);
        yield* h.EditorOpenPath({ ...scope, path: "src/a.ts", how: "open" });
        yield* h.EditorOpenPath({ ...scope, path: "./src", how: "reveal" });
        expect(failure(yield* Effect.exit(h.EditorOpenPath({ ...scope, path: "run.sh", how: "open" })))).toContain("bad-path");
        expect(failure(yield* Effect.exit(h.EditorOpenPath({ ...scope, path: "src/none.ts", how: "reveal" })))).toContain("not-found");
        expect(opened).toEqual([[join(f.repo, "src", "a.ts")], ["-R", join(f.repo, "src")]]);
      }),
    { onOpen: (args) => void opened.push([...args]) },
  );
});

test("a removed worktree, another project's worktree, an unknown project", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      const other = yield* Projects.insertOrGet({ name: "q", path: join(f.repo, "..", "other") });
      expect(failure(yield* Effect.exit(h.EditorListDir({ projectId: other.id, target: CARD, path: "" })))).toContain("NotFound");
      expect(failure(yield* Effect.exit(h.EditorListDir({ projectId: "nope", target: PROJECT, path: "" })))).toContain("NotFound");
      yield* Worktrees.setState("wt-1", "active", "removed");
      expect(failure(yield* Effect.exit(h.EditorListDir({ projectId: f.projectId, target: CARD, path: "" })))).toContain("missing");
    }),
  );
});
