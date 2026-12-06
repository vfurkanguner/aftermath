import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScmTarget } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import type { LiveRun } from "../kanban/engine.js";
import { gitTest as test } from "../test-support/git-test.js";
import { buildScmHandlers, type ScmEngine } from "./scm.js";

/*
 * Git panel §1, §5, §7: the handlers on a real database and real repositories, with a stand-in
 * engine: targets resolve (project checkout, card worktree), a card worktree refuses writes while
 * a run of its card is live, the Undo stack follows commits, and an owner commit in a card worktree
 * in Review has the card reviewed again.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

type Fixture = { dir: string; repo: string; worktree: string; projectId: string };

/** A project repo with one commit, a card in `column` and its worktree on `aftermath/t`. */
const fixture = (column: Cards.CardRow["column"]) =>
  Effect.gen(function* () {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "scm-handlers-")));
    dirs.push(dir);
    const repo = join(dir, "proj");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Owner");
    git(repo, "config", "user.email", "o@o");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "a.txt"), "one\n");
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
    return { dir, repo, worktree, projectId: project.id } satisfies Fixture;
  });

const fakeEngine = () => {
  const live = new Set<string>();
  const calls: string[] = [];
  const engine: ScmEngine = {
    withGit: (_projectId, effect) => effect,
    liveRunOf: (cardId) => (live.has(cardId) ? ({} as LiveRun) : undefined),
    suiteRunningOf: () => false,
    refreshGit: (projectId) => Effect.sync(() => void calls.push(`refresh:${projectId}`)),
    changed: () => Effect.sync(() => void calls.push("changed")),
    resume: ((cardId: string) => Effect.sync(() => (calls.push(`resume:${cardId}`), null))) as ScmEngine["resume"],
    move: ((p: { cardId: string; toColumn: string }) =>
      Effect.sync(() => (calls.push(`move:${p.cardId}:${p.toColumn}`), null))) as ScmEngine["move"],
  };
  return { engine, live, calls };
};

const run = <A>(column: Cards.CardRow["column"], body: (f: Fixture, h: ReturnType<typeof buildScmHandlers>, e: ReturnType<typeof fakeEngine>) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dataDir = mkdtempSync(join(tmpdir(), "scm-handlers-db-"));
  dirs.push(dataDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const f = yield* fixture(column);
      const sql = yield* SqlClient.SqlClient;
      const e = fakeEngine();
      return yield* body(f, buildScmHandlers(sql, e.engine), e);
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
  );
};

const PROJECT: ScmTarget = { kind: "project" };
const CARD: ScmTarget = { kind: "card", cardId: "card-1" };

test("status of the project checkout and of a card worktree; .aftermath never listed; targets list the card", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      writeFileSync(join(f.repo, "a.txt"), "two\n");
      writeFileSync(join(f.worktree, "card.txt"), "c\n");
      const project = yield* h.ScmGetStatus({ projectId: f.projectId, target: PROJECT });
      expect(project.state).toBe("ok");
      if (project.state !== "ok") return;
      expect(project.entries.map((e) => e.path)).toEqual(["a.txt"]);
      expect(project.hooks).toBe("owner");
      expect(project.header.branch).toBe("main");
      const card = yield* h.ScmGetStatus({ projectId: f.projectId, target: CARD });
      if (card.state !== "ok") throw new Error(card.state);
      expect(card.entries.map((e) => e.path)).toEqual(["card.txt"]);
      expect(card.hooks).toBe("off");
      expect(card.header.branch).toBe("aftermath/t");
      expect(yield* h.ScmTargets({ projectId: f.projectId })).toEqual([
        { cardId: "card-1", title: "Card one", column: "review", running: false },
      ]);
    }),
  );
});

test("a card of another project, or an unknown project, is NotFound", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      const other = yield* Projects.insertOrGet({ name: "q", path: join(f.dir, "other") });
      const exit = yield* Effect.exit(h.ScmGetStatus({ projectId: other.id, target: CARD }));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotFound");
      const none = yield* Effect.exit(h.ScmGetStatus({ projectId: "nope", target: PROJECT }));
      expect(Exit.isFailure(none) && JSON.stringify(none.cause)).toContain("NotFound");
    }),
  );
});

test("a card worktree refuses writes while its card runs; the status says why", async () => {
  await run("in_progress", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.worktree, "card.txt"), "c\n");
      e.live.add("card-1");
      const status = yield* h.ScmGetStatus({ projectId: f.projectId, target: CARD });
      expect(status.state === "ok" && status.writeBlock).toBe("An agent is running on this card — stop it to edit");
      const exit = yield* Effect.exit(h.ScmStage({ projectId: f.projectId, target: CARD, paths: ["card.txt"] }));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("agent-running");
      expect(out(f.worktree, "diff", "--cached", "--name-only")).toBe("");
      expect((yield* h.ScmTargets({ projectId: f.projectId }))[0]?.running).toBe(true);
    }),
  );
});

test("commit in a Review card's worktree: the Undo stack has it and the card's review runs again", async () => {
  await run("review", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.worktree, "card.txt"), "c\n");
      yield* h.ScmStage({ projectId: f.projectId, target: CARD, paths: ["card.txt"] });
      expect(e.calls).toEqual(["changed"]);
      const { sha } = yield* h.ScmCommit({ projectId: f.projectId, target: CARD, message: "Owner fix" });
      expect(out(f.worktree, "rev-parse", "HEAD")).toBe(sha);
      expect(e.calls).toContain("resume:card-1");
      const undo = yield* h.ScmUndoList({ projectId: f.projectId, target: CARD });
      expect(undo.map((u) => [u.kind, u.label, u.undone])).toEqual([["commit", "Commit “Owner fix” on aftermath/t", false]]);
      // The project's own stack is separate.
      expect(yield* h.ScmUndoList({ projectId: f.projectId, target: PROJECT })).toEqual([]);
      const id = undo[0]?.id ?? -1;
      yield* h.ScmUndo({ projectId: f.projectId, target: CARD, id });
      expect(out(f.worktree, "diff", "--cached", "--name-only")).toBe("card.txt");
      expect((yield* h.ScmUndoList({ projectId: f.projectId, target: CARD }))[0]?.undone).toBe(true);
      const again = yield* Effect.exit(h.ScmUndo({ projectId: f.projectId, target: CARD, id }));
      expect(Exit.isFailure(again) && JSON.stringify(again.cause)).toContain("Only the newest change");
    }),
  );
});

test("a commit in a Test card's worktree sends the card back to Review", async () => {
  await run("test", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.worktree, "card.txt"), "c\n");
      yield* h.ScmStage({ projectId: f.projectId, target: CARD, paths: ["card.txt"] });
      yield* h.ScmCommit({ projectId: f.projectId, target: CARD, message: "m" });
      expect(e.calls).toContain("move:card-1:review");
    }),
  );
});

test("a refused discard on a card changes nothing and never sends the card back to review", async () => {
  await run("test", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.worktree, "card.txt"), "c\n");
      yield* h.ScmStage({ projectId: f.projectId, target: CARD, paths: ["card.txt"] });
      // Only staged changes, and a path the status no longer lists: both refused before any change.
      for (const path of ["card.txt", "gone.txt"]) {
        const exit = yield* Effect.exit(h.ScmDiscard({ projectId: f.projectId, target: CARD, paths: [path] }));
        expect(Exit.isFailure(exit)).toBe(true);
      }
      expect(e.calls.filter((c) => c.startsWith("move:") || c.startsWith("resume:"))).toEqual([]);
      expect(yield* h.ScmUndoList({ projectId: f.projectId, target: CARD })).toEqual([]);
      // A real discard does.
      writeFileSync(join(f.worktree, "a.txt"), "changed\n");
      yield* h.ScmDiscard({ projectId: f.projectId, target: CARD, paths: ["a.txt"] });
      expect(e.calls).toContain("move:card-1:review");
    }),
  );
});

test("project checkout: discard and its undo; the board line is refreshed; push is project-only", async () => {
  await run("review", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.repo, "a.txt"), "edited\n");
      yield* h.ScmDiscard({ projectId: f.projectId, target: PROJECT, paths: ["a.txt"] });
      expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("one\n");
      expect(e.calls).toEqual([`refresh:${f.projectId}`]);
      const [entry] = yield* h.ScmUndoList({ projectId: f.projectId, target: PROJECT });
      expect(entry?.label).toBe("Discard a.txt");
      yield* h.ScmUndo({ projectId: f.projectId, target: PROJECT, id: entry?.id ?? -1 });
      expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("edited\n");
      const push = yield* Effect.exit(h.ScmPush({ projectId: f.projectId, target: CARD }));
      expect(Exit.isFailure(push) && JSON.stringify(push.cause)).toContain("merge queue");
      // No remote at all: the push says so.
      const noRemote = yield* Effect.exit(h.ScmPush({ projectId: f.projectId, target: PROJECT }));
      expect(Exit.isFailure(noRemote) && JSON.stringify(noRemote.cause)).toContain("no remote");
    }),
  );
});
