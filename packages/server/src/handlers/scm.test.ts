import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardCard, hunkSelection, parsePatch, type ScmTarget } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { clearWorktreeSizes } from "../git/scm/scm-p8b.js";
import { setWorktreesHome } from "../git/worktree-location.js";
import type { LiveRun } from "../kanban/engine.js";
import { gitTest as test } from "../test-support/git-test.js";
import { buildScmHandlers, cleanDraft, type ScmEngine, type ScmOptions } from "./scm.js";

/*
 * Git panel §1, §5, §7: the handlers on a real database and real repositories, with a stand-in
 * engine: targets resolve (project checkout, card worktree), a card worktree refuses writes while
 * a run of its card is live, the Undo stack follows commits, and an owner commit in a card worktree
 * in Review has the card reviewed again.
 */

const dirs: string[] = [];
afterEach(() => {
  delete process.env.AFTERMATH_TEST_GH_BIN;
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

const run = <A>(
  column: Cards.CardRow["column"],
  body: (f: Fixture, h: ReturnType<typeof buildScmHandlers>, e: ReturnType<typeof fakeEngine>) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
  opts: ScmOptions = {},
) => {
  const dataDir = mkdtempSync(join(tmpdir(), "scm-handlers-db-"));
  dirs.push(dataDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const f = yield* fixture(column);
      const sql = yield* SqlClient.SqlClient;
      const e = fakeEngine();
      return yield* body(f, buildScmHandlers(sql, e.engine, opts), e);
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

// Part 2 (spec 2026-12-07-git-panel-part-2-design.md).

test("part 2: line staging is blocked while the card runs; a discard of lines re-runs review and is undoable", async () => {
  await run("review", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.worktree, "a.txt"), "one\ntwo\n");
      const diff = yield* h.ScmFileDiff({ projectId: f.projectId, target: CARD, path: "a.txt", side: "unstaged" });
      const selection = hunkSelection(parsePatch(diff.file.patch ?? "")!, 0);
      const req = { projectId: f.projectId, target: CARD, path: "a.txt", side: "unstaged" as const, patchHash: diff.patchHash, selection };
      e.live.add("card-1");
      const blocked = yield* Effect.exit(h.ScmApplySelection({ ...req, action: "stage" }));
      expect(Exit.isFailure(blocked) && JSON.stringify(blocked.cause)).toContain("agent-running");
      e.live.delete("card-1");
      yield* h.ScmApplySelection({ ...req, action: "discard" });
      expect(readFileSync(join(f.worktree, "a.txt"), "utf8")).toBe("one\n");
      expect(e.calls).toContain("resume:card-1");
      const undo = yield* h.ScmUndoList({ projectId: f.projectId, target: CARD });
      expect(undo[0]?.label).toBe("Discard 1 line in a.txt");
      yield* h.ScmUndo({ projectId: f.projectId, target: CARD, id: undo[0]?.id ?? -1 });
      expect(readFileSync(join(f.worktree, "a.txt"), "utf8")).toBe("one\ntwo\n");
    }),
  );
});

test("part 2: the ✨ draft reads the staged diff and only fills text; nothing is committed", async () => {
  const prompts: string[] = [];
  await run(
    "review",
    (f, h) =>
      Effect.gen(function* () {
        const none = yield* Effect.exit(h.ScmDraftMessage({ projectId: f.projectId, target: PROJECT }));
        expect(Exit.isFailure(none) && JSON.stringify(none.cause)).toContain("nothing-staged");
        expect(prompts).toEqual([]);
        writeFileSync(join(f.repo, "a.txt"), "two\n");
        git(f.repo, "add", "a.txt");
        const head = out(f.repo, "rev-parse", "HEAD");
        const { message } = yield* h.ScmDraftMessage({ projectId: f.projectId, target: PROJECT });
        expect(message).toBe("Change a to two");
        expect(prompts[0]).toContain("+two");
        expect(out(f.repo, "rev-parse", "HEAD")).toBe(head);
      }),
    {
      drafter: (_system, prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return "```\nChange a to two\n```";
        }),
    },
  );
  expect(cleanDraft('"Quoted"')).toBe("Quoted");
});

test("part 2: history pages join their lanes; a card target logs its own branch", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      for (const i of [1, 2, 3]) {
        writeFileSync(join(f.repo, "a.txt"), `${i}\n`);
        git(f.repo, "commit", "-q", "-am", `c${i}`);
      }
      const first = yield* h.ScmLog({ projectId: f.projectId, target: PROJECT, skip: 0, limit: 2 });
      expect(first.commits.map((c) => c.subject)).toEqual(["c3", "c2"]);
      expect(first.hasMore).toBe(true);
      const second = yield* h.ScmLog({ projectId: f.projectId, target: PROJECT, skip: 2, limit: 2 });
      expect(second.commits.map((c) => c.subject)).toEqual(["c1", "init"]);
      expect(second.hasMore).toBe(false);
      expect(second.commits[0]?.top).toEqual([{ from: 0, to: 0, color: 0 }]);
      const card = yield* h.ScmLog({ projectId: f.projectId, target: CARD, skip: 0, limit: 10 });
      expect(card.commits.map((c) => c.subject)).toEqual(["init"]);
      const detail = yield* h.ScmCommitDetail({ projectId: f.projectId, target: PROJECT, sha: first.commits[0]?.sha ?? "" });
      expect(detail.files.map((x) => x.path)).toEqual(["a.txt"]);
    }),
  );
});

test("UI v2 Pull requests: every git project's pull requests, newest first; a card's branch is an agent's", async () => {
  const listed = await run("review", (f, h) =>
    Effect.gen(function* () {
      // A project folder that is not a git checkout has no pull requests and no hint.
      const plain = join(f.dir, "plain");
      mkdirSync(plain);
      yield* Projects.insertOrGet({ name: "plain", path: plain });
      const prs = [
        { number: 1, title: "Old", headRefName: "me/old", updatedAt: "2026-12-01T00:00:00Z", state: "OPEN" },
        { number: 2, title: "Card", headRefName: "aftermath/t", updatedAt: "2026-12-13T00:00:00Z", state: "OPEN" },
      ];
      const bin = join(f.dir, "gh");
      writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${join(f.dir, "gh-args")}\necho '${JSON.stringify(prs)}'\n`, { mode: 0o755 });
      process.env.AFTERMATH_TEST_GH_BIN = bin;
      const result = yield* h.ScmPrList({ state: "open" });
      expect(readFileSync(join(f.dir, "gh-args"), "utf8")).toContain("pr list --author @me --state open");
      // UI v3: one project's, everyone's.
      const one = yield* h.ScmPrList({ state: "open", projectId: f.projectId, author: "anyone" });
      expect(readFileSync(join(f.dir, "gh-args"), "utf8")).toContain("pr list --state open");
      expect(one.items.map((p) => p.number)).toEqual([2, 1]);
      expect(Exit.isFailure(yield* Effect.exit(h.ScmPrList({ state: "open", projectId: "nope" })))).toBe(true);
      return result;
    }),
  );
  expect(listed.unavailable).toEqual([]);
  expect(listed.items.map((p) => [p.number, p.projectName, p.byAgent])).toEqual([
    [2, "p", true],
    [1, "p", false],
  ]);
});

test("UI v3 Issues: everyone's issues per git project, newest first; no gh is the project's hint", async () => {
  const [listed, one, missing] = await run("review", (f, h) =>
    Effect.gen(function* () {
      const plain = join(f.dir, "plain");
      mkdirSync(plain);
      yield* Projects.insertOrGet({ name: "plain", path: plain });
      const issues = [
        {
          number: 7,
          title: "Old",
          state: "OPEN",
          author: { login: "ana" },
          assignees: [{ login: "bo" }],
          labels: [{ name: "bug" }],
          updatedAt: "2026-12-01T00:00:00Z",
          createdAt: "2026-11-01T00:00:00Z",
        },
        { number: 9, title: "New", state: "OPEN", author: null, updatedAt: "2026-12-13T00:00:00Z" },
      ];
      const bin = join(f.dir, "gh");
      writeFileSync(bin, `#!/bin/sh\necho "$@" > ${join(f.dir, "gh-args")}\necho '${JSON.stringify(issues)}'\n`, { mode: 0o755 });
      process.env.AFTERMATH_TEST_GH_BIN = bin;
      const listed = yield* h.ScmIssueList({ state: "open" });
      const args = readFileSync(join(f.dir, "gh-args"), "utf8");
      expect(args).toContain("issue list --state open");
      expect(args).not.toContain("@me");
      const one = yield* h.ScmIssueList({ state: "open", projectId: f.projectId });
      // UI v3: the owner's own, by assignment or authorship.
      yield* h.ScmIssueList({ state: "open", projectId: f.projectId, filter: "assigned" });
      expect(readFileSync(join(f.dir, "gh-args"), "utf8")).toContain("issue list --assignee @me --state open");
      yield* h.ScmIssueList({ state: "open", projectId: f.projectId, filter: "created" });
      expect(readFileSync(join(f.dir, "gh-args"), "utf8")).toContain("issue list --author @me --state open");
      const unknown = yield* Effect.exit(h.ScmIssueList({ state: "open", projectId: "nope" }));
      expect(Exit.isFailure(unknown)).toBe(true);
      process.env.AFTERMATH_TEST_GH_BIN = join(f.dir, "no-such-gh");
      const missing = yield* h.ScmIssueList({ state: "closed" });
      return [listed, one, missing] as const;
    }),
  );
  expect(listed.unavailable).toEqual([]);
  expect(listed.items.map((i) => [i.number, i.projectName, i.author, i.assignees, i.labels])).toEqual([
    [9, "p", "", [], []],
    [7, "p", "ana", ["bo"], ["bug"]],
  ]);
  expect(one.items.map((i) => i.number)).toEqual([9, 7]);
  expect(missing.items).toEqual([]);
  expect(missing.unavailable.map((u) => [u.projectName, u.hint])).toEqual([["p", "Install the GitHub CLI (gh) to see and open pull requests"]]);
});

test("UI v3 Worktrees: every git worktree, linked to its card; dirty only when asked", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      // A worktree Aftermath did not make, detached.
      const loose = join(f.dir, "loose");
      git(f.repo, "worktree", "add", "-q", "--detach", loose);
      writeFileSync(join(f.worktree, "new.txt"), "n\n");
      const plain = yield* h.ScmWorktreeList({ projectId: f.projectId });
      expect(plain.map((w) => [w.path, w.branch, w.isMain, w.detached, w.cardId, w.origin])).toEqual([
        [f.repo, "main", true, false, null, null],
        [loose, null, false, true, null, null],
        [f.worktree, "aftermath/t", false, false, "card-1", "card"],
      ]);
      expect(plain.every((w) => w.head === out(f.repo, "rev-parse", "HEAD"))).toBe(true);
      expect(plain.some((w) => "dirty" in w)).toBe(false);
      const dirty = yield* h.ScmWorktreeList({ projectId: f.projectId, dirty: true });
      expect(dirty.map((w) => [w.path, w.dirty])).toEqual([
        [f.repo, false],
        [loose, false],
        [f.worktree, true],
      ]);
    }),
  );
});

// ---------------------------------------------------------------------------------------------
// UI v3 P8b: branch details, worktree sizes, Prune idle, New worktree, Add to board, Revert.
// ---------------------------------------------------------------------------------------------

const refusal = (exit: Exit.Exit<unknown, unknown>): { reason?: string; message?: string } =>
  Exit.isFailure(exit) ? ((exit.cause.reasons[0] as { error?: { reason?: string; message?: string } } | undefined)?.error ?? {}) : {};

test("P8b branches: local and remote, ahead/behind against the upstream and the base, card branches marked", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      git(f.repo, "switch", "-q", "-c", "feat");
      writeFileSync(join(f.repo, "f.txt"), "f\n");
      git(f.repo, "add", ".");
      git(f.repo, "commit", "-q", "-m", "feat one");
      writeFileSync(join(f.repo, "f.txt"), "g\n");
      git(f.repo, "commit", "-q", "-am", "feat two");
      git(f.repo, "branch", "-q", "-u", "main");
      git(f.repo, "switch", "-q", "main");
      const d = yield* h.ScmBranchDetails({ projectId: f.projectId });
      expect(d.base).toBe("main");
      expect(d.truncated).toBe(false);
      const feat = d.branches.find((b) => b.name === "feat");
      expect(feat).toMatchObject({ remote: false, current: false, upstream: "main", ahead: 2, behind: 0, aheadBase: 2, behindBase: 0, subject: "feat two", author: "t", card: false });
      expect(d.branches.find((b) => b.name === "main")).toMatchObject({ current: true, aheadBase: null, behindBase: null, upstream: null, ahead: null });
      expect(d.branches.find((b) => b.name === "aftermath/t")).toMatchObject({ card: true, aheadBase: 0, behindBase: 0 });
    }),
  );
});

test("P8b revert: a commit reverted on the branch and undone; a dirty tree, a merge and a conflict change nothing", async () => {
  await run("review", (f, h, e) =>
    Effect.gen(function* () {
      writeFileSync(join(f.repo, "b.txt"), "b\n");
      git(f.repo, "add", "b.txt");
      git(f.repo, "commit", "-q", "-m", "add b");
      const added = out(f.repo, "rev-parse", "HEAD");
      writeFileSync(join(f.repo, "a.txt"), "dirty\n");
      const dirty = yield* Effect.exit(h.ScmRevert({ projectId: f.projectId, target: PROJECT, sha: added }));
      expect(refusal(dirty).reason).toBe("changed");
      git(f.repo, "checkout", "-q", "--", "a.txt");
      expect(refusal(yield* Effect.exit(h.ScmRevert({ projectId: f.projectId, target: PROJECT, sha: "abc" }))).reason).toBe("not-allowed");
      const { sha } = yield* h.ScmRevert({ projectId: f.projectId, target: PROJECT, sha: added });
      expect(out(f.repo, "rev-parse", "HEAD")).toBe(sha);
      expect(out(f.repo, "log", "-1", "--format=%s")).toBe('Revert "add b"');
      expect(existsSync(join(f.repo, "b.txt"))).toBe(false);
      expect(e.calls).toContain(`refresh:${f.projectId}`);
      const [top] = yield* h.ScmUndoList({ projectId: f.projectId, target: PROJECT });
      expect(top?.label).toBe("Revert “add b” on main");
      yield* h.ScmUndo({ projectId: f.projectId, target: PROJECT, id: top?.id ?? 0 });
      expect(out(f.repo, "rev-parse", "HEAD")).toBe(added);

      // A conflict: the later change to a.txt clashes; the revert is aborted, nothing moves.
      writeFileSync(join(f.repo, "a.txt"), "two\n");
      git(f.repo, "commit", "-q", "-am", "two");
      const two = out(f.repo, "rev-parse", "HEAD");
      writeFileSync(join(f.repo, "a.txt"), "three\n");
      git(f.repo, "commit", "-q", "-am", "three");
      const head = out(f.repo, "rev-parse", "HEAD");
      const clash = yield* Effect.exit(h.ScmRevert({ projectId: f.projectId, target: PROJECT, sha: two }));
      expect(refusal(clash).message).toBe("The revert conflicts with later changes; nothing was changed");
      expect(out(f.repo, "rev-parse", "HEAD")).toBe(head);
      expect(out(f.repo, "status", "--porcelain", "-uno")).toBe("");

      // A merge commit is refused.
      git(f.repo, "switch", "-q", "-c", "side", added);
      writeFileSync(join(f.repo, "s.txt"), "s\n");
      git(f.repo, "add", "s.txt");
      git(f.repo, "commit", "-q", "-m", "side");
      git(f.repo, "switch", "-q", "main");
      git(f.repo, "merge", "-q", "--no-ff", "-m", "merge side", "side");
      const merge = out(f.repo, "rev-parse", "HEAD");
      expect(refusal(yield* Effect.exit(h.ScmRevert({ projectId: f.projectId, target: PROJECT, sha: merge }))).reason).toBe("not-allowed");
    }),
  );
});

test("P8b revert in a card worktree is refused while its card runs", async () => {
  await run("review", (f, h, e) =>
    Effect.gen(function* () {
      e.live.add("card-1");
      const sha = out(f.worktree, "rev-parse", "HEAD");
      const exit = yield* Effect.exit(h.ScmRevert({ projectId: f.projectId, target: CARD, sha }));
      expect(refusal(exit).reason).toBe("agent-running");
    }),
  );
});

test("P8b worktrees: idle ones flagged; Prune idle removes only those, keeps the rest with why; sizes cached", async () => {
  await run("review", (f, h) =>
    Effect.gen(function* () {
      const old = new Date("2020-01-01T00:00:00Z");
      const oldEnv = { ...process.env, GIT_COMMITTER_DATE: old.toISOString(), GIT_AUTHOR_DATE: old.toISOString() };
      const ageWorktree = (path: string) => {
        const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: path }).toString().trim();
        for (const name of ["index", "HEAD"]) utimesSync(join(gitDir, name), old, old);
      };
      const makeOld = (name: string) => {
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "-m", name, `HEAD^{tree}`], { cwd: f.repo, env: oldEnv });
        const sha = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "-m", name, "HEAD^{tree}"], { cwd: f.repo, env: oldEnv })
          .toString()
          .trim();
        git(f.repo, "branch", name, sha);
        const path = join(f.dir, name);
        git(f.repo, "worktree", "add", "-q", path, name);
        ageWorktree(path);
        return path;
      };
      const idle = makeOld("idle");
      const messy = makeOld("messy");
      writeFileSync(join(messy, "wip.txt"), "w\n");
      ageWorktree(messy);
      const fresh = join(f.dir, "fresh");
      git(f.repo, "worktree", "add", "-q", "--detach", fresh);

      const list = yield* h.ScmWorktreeList({ projectId: f.projectId, dirty: true });
      const by = new Map(list.map((w) => [w.path, w]));
      expect(by.get(idle)?.idle).toBe(true);
      expect(by.get(messy)?.idle).toBe(false);
      expect(by.get(fresh)?.idle).toBe(false);
      expect(by.get(f.worktree)?.idle).toBe(false);
      expect(by.get(f.repo)?.idle).toBeUndefined();
      expect((by.get(idle)?.lastUsedAt ?? 0) < Date.now() - 30 * 86_400_000).toBe(true);

      clearWorktreeSizes();
      const sizes = yield* h.ScmWorktreeSizes({ projectId: f.projectId });
      expect(sizes.find((s) => s.path === f.repo)?.bytes).toBeGreaterThan(0);
      writeFileSync(join(idle, "big.bin"), Buffer.alloc(512 * 1024));
      const cached = yield* h.ScmWorktreeSizes({ projectId: f.projectId });
      expect(cached.find((s) => s.path === idle)?.bytes).toBe(sizes.find((s) => s.path === idle)?.bytes);
      const fresher = yield* h.ScmWorktreeSizes({ projectId: f.projectId, refresh: true });
      expect(fresher.find((s) => s.path === idle)?.bytes ?? 0).toBeGreaterThan(sizes.find((s) => s.path === idle)?.bytes ?? 0);
      rmSync(join(idle, "big.bin"));
      ageWorktree(idle);

      const pruned = yield* h.ScmWorktreePrune({ projectId: f.projectId, paths: [idle, messy, fresh, f.worktree, f.repo, "/elsewhere"] });
      expect(pruned.removed).toEqual([idle]);
      expect(Object.fromEntries(pruned.kept.map((k) => [k.path, k.reason]))).toEqual({
        [messy]: "has uncommitted changes",
        [fresh]: "detached HEAD",
        [f.worktree]: "belongs to a card or thread",
        [f.repo]: "the main checkout",
        "/elsewhere": "not a worktree of this repository",
      });
      expect(existsSync(idle)).toBe(false);
      expect(existsSync(join(messy, "wip.txt"))).toBe(true);
      // The branch stays: only the worktree goes.
      expect(out(f.repo, "branch", "--list", "idle")).toContain("idle");
    }),
  );
});

test("P8b New worktree: an owner branch in the worktrees folder; never a card's, a missing or a checked-out one", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "scm-wt-home-")));
  dirs.push(home);
  setWorktreesHome(home);
  try {
    await run("review", (f, h) =>
      Effect.gen(function* () {
        git(f.repo, "branch", "feature/x");
        const { path } = yield* h.ScmWorktreeAdd({ projectId: f.projectId, branch: "feature/x" });
        expect(path.startsWith(home)).toBe(true);
        expect(path.endsWith("branch-feature-x")).toBe(true);
        expect(out(path, "branch", "--show-current")).toBe("feature/x");
        const again = yield* Effect.exit(h.ScmWorktreeAdd({ projectId: f.projectId, branch: "feature/x" }));
        expect(refusal(again).message).toBe("feature/x is already checked out in a worktree");
        expect(refusal(yield* Effect.exit(h.ScmWorktreeAdd({ projectId: f.projectId, branch: "aftermath/t" }))).message).toBe("Card branches belong to their cards");
        expect(refusal(yield* Effect.exit(h.ScmWorktreeAdd({ projectId: f.projectId, branch: "nope" }))).message).toBe("There is no local branch nope");
        expect(refusal(yield* Effect.exit(h.ScmWorktreeAdd({ projectId: f.projectId, branch: "-x" }))).reason).toBe("not-allowed");
        const list = yield* h.ScmWorktreeList({ projectId: f.projectId });
        expect(list.find((w) => w.path === path)).toMatchObject({ branch: "feature/x", origin: null, cardId: null });
      }),
    );
  } finally {
    setWorktreesHome(null);
  }
});

test("P8b Add to board: a Backlog card from the issue, once; the issue list says it is on the board", async () => {
  const made: Array<{ title: string; description: string | undefined; link: string | undefined; column: string }> = [];
  let sql: SqlClient.SqlClient | null = null;
  const board: ScmOptions["board"] = {
    create: ((p: { projectId: string; column: string; title: string; description?: string; link?: string }) =>
      Effect.gen(function* () {
        made.push({ title: p.title, description: p.description, link: p.link, column: p.column });
        const row = yield* Cards.insert({
          id: `issue-card-${made.length}`,
          projectId: p.projectId,
          column: "backlog",
          rank: "b0",
          title: p.title,
          description: p.description ?? "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          ...(p.link === undefined ? {} : { link: p.link }),
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql as SqlClient.SqlClient));
        return { id: row.id } as BoardCard;
      })) as unknown as NonNullable<ScmOptions["board"]>["create"],
  };
  await run(
    "review",
    (f, h) =>
      Effect.gen(function* () {
        sql = yield* SqlClient.SqlClient;
        const url = "https://github.com/o/r/issues/12";
        const bin = join(f.dir, "gh");
        writeFileSync(
          bin,
          `#!/bin/sh\ncase "$*" in\n*"issue view 12"*) echo '{"number":12,"url":"${url}","title":"Lanes jump","body":"Drop near the edge","state":"OPEN"}' ;;\n*"issue list"*) echo '[{"number":12,"url":"${url}","title":"Lanes jump","state":"OPEN","comments":3},{"number":13,"url":"https://github.com/o/r/issues/13","title":"Other","state":"OPEN"}]' ;;\n*) exit 1 ;;\nesac\n`,
          { mode: 0o755 },
        );
        process.env.AFTERMATH_TEST_GH_BIN = bin;
        const before = yield* h.ScmIssueList({ state: "open", projectId: f.projectId });
        expect(before.items.map((i) => [i.number, i.comments, i.cardId])).toEqual([
          [12, 3, undefined],
          [13, undefined, undefined],
        ]);
        const first = yield* h.ScmIssueAddToBoard({ projectId: f.projectId, number: 12 });
        expect(first.created).toBe(true);
        expect(made).toEqual([{ title: "Lanes jump", description: `Drop near the edge\n\nFrom GitHub issue #12: ${url}`, link: url, column: "backlog" }]);
        const again = yield* h.ScmIssueAddToBoard({ projectId: f.projectId, number: 12 });
        expect(again).toEqual({ cardId: first.cardId, created: false });
        expect(made).toHaveLength(1);
        const after = yield* h.ScmIssueList({ state: "open", projectId: f.projectId });
        expect(after.items.map((i) => [i.number, i.cardId])).toEqual([
          [12, first.cardId],
          [13, undefined],
        ]);
        const broken = yield* Effect.exit(h.ScmIssueAddToBoard({ projectId: f.projectId, number: 99 }));
        expect(refusal(broken).reason).toBe("gh");
      }),
    { board },
  );
});

test("Pull and push: a rejected push is pulled under and pushed; a conflict stops before the push", async () => {
  await run(
    "review",
    (f, h) =>
      Effect.gen(function* () {
        const bare = join(f.dir, "remote.git");
        git(f.dir, "clone", "-q", "--bare", f.repo, bare);
        git(f.repo, "remote", "add", "origin", bare);
        git(f.repo, "fetch", "-q");
        git(f.repo, "branch", "-q", "--set-upstream-to=origin/main", "main");
        const other = join(f.dir, "other");
        git(f.dir, "clone", "-q", bare, other);
        const theirs = (text: string) => {
          git(other, "pull", "-q", "--rebase");
          writeFileSync(join(other, "a.txt"), text);
          git(other, "commit", "-q", "-am", "Theirs");
          git(other, "push", "-q");
        };
        const base = { projectId: f.projectId, target: PROJECT };
        theirs("theirs\n");
        writeFileSync(join(f.repo, "b.txt"), "mine\n");
        git(f.repo, "add", "b.txt");
        git(f.repo, "commit", "-q", "-m", "Mine");
        const rejected = yield* Effect.exit(h.ScmPush(base));
        expect(JSON.stringify(rejected)).toContain("rejected");
        expect(yield* h.ScmPullRebase({ ...base, push: true })).toEqual({ outcome: "done", message: "Pulled 1 commit. Pushed main to origin" });
        expect(out(bare, "log", "--format=%s", "main")).toBe("Mine\nTheirs\ninit");

        theirs("again\n");
        writeFileSync(join(f.repo, "a.txt"), "clash\n");
        git(f.repo, "commit", "-q", "-am", "Clash");
        const before = out(bare, "rev-parse", "main");
        expect((yield* h.ScmPullRebase({ ...base, push: true })).outcome).toBe("conflicts");
        expect(out(bare, "rev-parse", "main")).toBe(before);
        const status = yield* h.ScmGetStatus(base);
        expect(status).toMatchObject({ state: "ok", operation: "rebase" });
        expect(JSON.stringify(yield* Effect.exit(h.ScmFinishMerge(base)))).toContain("still has conflicts");
        yield* h.ScmCancelMerge(base);
        expect(yield* h.ScmGetStatus(base)).not.toHaveProperty("operation");
        // Without `push`, a pull never pushes; a card's worktree has neither.
        git(f.repo, "reset", "-q", "--hard", "HEAD~1");
        expect(yield* h.ScmPullRebase({ ...base, push: false })).toEqual({ outcome: "done", message: "Pulled 1 commit" });
        expect(JSON.stringify(yield* Effect.exit(h.ScmPullRebase({ projectId: f.projectId, target: CARD, push: true })))).toContain("project checkout");
      }),
    { testAllowFileProtocol: true },
  );
});
