import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { afterAll, beforeAll, describe, expect, test as plainTest } from "vite-plus/test";
import type { GitRefMoveRow } from "../db/git-ref-moves.js";
import { gitTest as test } from "../test-support/git-test.js";
import {
  type CardSyncResult,
  cardSyncAction,
  cardSyncStep,
  cardSyncTurnFor,
  withMainNote,
  cardSyncActivity,
  cardSyncTurnOf,
  countsAsDirty,
  mainAheadOf,
  savedUncommittedLine,
  mergeMainMessage,
  startedConflictNote,
  undoCardSync,
  updateCardFromMain,
} from "./card-sync.js";
import type { RefMove, RefMoveLog } from "./sync.js";
import { createWorktree, ensureExcluded, repoFacts } from "./worktree.js";

/** 2026-12-07: a card's branch takes main before a run (`card-sync.ts`). */

let dir = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

const commit = (cwd: string, name: string, content = `${name}\n`) => {
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return out(cwd, "rev-parse", "HEAD");
};

/** An in-memory ref-move log. */
const memoryLog = () => {
  const rows: GitRefMoveRow[] = [];
  const log: RefMoveLog = {
    record: (move: RefMove) =>
      Effect.sync(() => {
        const id = rows.length + 1;
        rows.push({ ...move, id, at: Date.now() });
        return id;
      }),
    discard: (id) =>
      Effect.sync(() => {
        const i = rows.findIndex((r) => r.id === id);
        if (i >= 0) rows.splice(i, 1);
      }),
    last: () => Effect.sync(() => rows.at(-1) ?? null),
    lastOnRef: (_projectId, ref) => Effect.sync(() => rows.findLast((r) => r.ref === ref) ?? null),
  };
  return { rows, log };
};

/** A project on `main` with a card worktree made from its HEAD. */
const project = async () => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  commit(root, "README.md");
  const facts = await Effect.runPromise(repoFacts(root));
  await Effect.runPromise(ensureExcluded(facts.commonDir));
  const base = facts.headSha ?? "";
  const made = await Effect.runPromise(createWorktree(root, `card-${n}`, base));
  return { root, base, path: made.path, branch: made.branch };
};

const run = (
  p: Awaited<ReturnType<typeof project>>,
  moves: RefMoveLog,
  baseSha = p.base,
  opts: { cardId?: string; onMoved?: (baseSha: string) => Effect.Effect<void>; startConflictedMerge?: boolean } = {},
) =>
  Effect.runPromise(
    updateCardFromMain({
      projectId: "p",
      cardId: opts.cardId ?? "c1",
      ...(opts.onMoved === undefined ? {} : { onMoved: opts.onMoved }),
      ...(opts.startConflictedMerge === undefined ? {} : { startConflictedMerge: opts.startConflictedMerge }),
      root: p.root,
      worktree: { path: p.path, branch: p.branch, baseRef: "main", baseSha },
      moves,
      withGit: (effect) => effect,
    }),
  );

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-card-sync-")));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cardSyncAction (pure)", () => {
  const conflict: CardSyncResult = { kind: "conflict", main: "main", mainSha: "a".repeat(40) };

  plainTest("a conflict in an In progress run is the agent's: the run starts with the note", () => {
    const action = cardSyncAction("work", conflict);
    expect(action.kind).toBe("note");
    expect(action.kind === "note" && action.note).toContain(`git merge ${"a".repeat(40)}`);
  });

  plainTest("a conflict in a Review or Test run waits for the owner", () => {
    expect(cardSyncAction("review", conflict).kind).toBe("wait");
    expect(cardSyncAction("test", conflict).kind).toBe("wait");
  });

  plainTest("anything else lets the run go", () => {
    for (const r of [
      { kind: "up-to-date" },
      { kind: "skipped", reason: "x" },
      { kind: "base-moved", baseSha: "b" },
    ] as const satisfies ReadonlyArray<CardSyncResult>) {
      expect(cardSyncAction("review", r)).toEqual({ kind: "go" });
    }
  });

  plainTest("run kinds: review and test are their own columns, setup takes none, the rest are In progress", () => {
    expect(cardSyncTurnOf("review")).toBe("review");
    expect(cardSyncTurnOf("test")).toBe("test");
    expect(cardSyncTurnOf("setup")).toBeNull();
    for (const k of ["first", "continue", "resume", "reply", "fix"]) expect(cardSyncTurnOf(k)).toBe("work");
  });

  plainTest("generated e2e output and the harness's own folder are not uncommitted changes", () => {
    expect(countsAsDirty("?? e2e/artifacts/run-1/trace.zip")).toBe(false);
    expect(countsAsDirty("?? .aftermath/e2e/report.json")).toBe(false);
    expect(countsAsDirty(" M src/app.ts")).toBe(true);
    expect(countsAsDirty("?? packages/x/e2e/artifacts/y")).toBe(true);
  });

  plainTest("the activity says when the worktree's changes kept the old base", () => {
    expect(cardSyncActivity({ kind: "skipped", reason: "uncommitted changes in the card's worktree" })).toContain("could not be saved");
    expect(cardSyncActivity({ kind: "up-to-date" })).toBeNull();
  });
});

describe("the engine's wiring (pure): what a run does with the update", () => {
  const conflict: CardSyncResult = { kind: "conflict", main: "main", mainSha: "a".repeat(40) };
  const M = "b".repeat(40);

  plainTest("the setting off: no run takes main", () => {
    for (const k of ["first", "fix", "review", "test"]) expect(cardSyncTurnFor(false, k)).toBeNull();
    expect(cardSyncTurnFor(true, "review")).toBe("review");
  });

  plainTest("In progress with a conflict: the run goes, its prompt starts with the note", () => {
    const step = cardSyncStep("work", conflict);
    expect(step).toMatchObject({ base: null, wait: null });
    expect(step.note).toContain("conflicts");
    expect(withMainNote("the task", step.note ?? undefined)).toBe(`${step.note}\n\nthe task`);
    expect(withMainNote("the task", undefined)).toBe("the task");
  });

  plainTest("Review and Test with a conflict: the run stops and the card waits", () => {
    for (const turn of ["review", "test"] as const) {
      const step = cardSyncStep(turn, conflict);
      expect(step.note).toBeNull();
      expect(step.wait).toContain("Move it to In progress");
      expect(step.activity).toContain("conflicts");
    }
  });

  plainTest("a merge: the run uses main as its base, already written by the move (onMoved)", () => {
    expect(cardSyncStep("test", { kind: "merged", oldSha: "o", newSha: "n", baseSha: M, main: "main" })).toMatchObject({
      base: M,
      recordBase: false,
      note: null,
      wait: null,
    });
    expect(cardSyncStep("review", { kind: "base-moved", baseSha: M })).toMatchObject({ base: M, recordBase: true });
    expect(cardSyncStep("work", { kind: "skipped", reason: "timed out" })).toEqual({
      base: null,
      recordBase: false,
      note: null,
      wait: null,
      conflict: null,
      activity: null,
    });
  });

  plainTest("board steward: a Review or Test stop carries the conflict (main and its sha), a work turn none", () => {
    expect(cardSyncStep("review", conflict).conflict).toEqual({ main: "main", mainSha: "a".repeat(40) });
    expect(cardSyncStep("work", conflict).conflict).toBeNull();
  });
});

describe("updateCardFromMain", () => {
  test("not behind main: a no-op, nothing logged", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    const { rows, log } = memoryLog();
    const head = out(p.path, "rev-parse", "HEAD");
    expect(await run(p, log)).toEqual({ kind: "up-to-date" });
    expect(rows).toEqual([]);
    expect(out(p.path, "rev-parse", "HEAD")).toBe(head);
  });

  test("behind and clean: a merge commit by Aftermath on the card's branch, logged as a card-sync move", async () => {
    const p = await project();
    const cardHead = commit(p.path, "card.txt");
    const mainHead = commit(p.root, "hotfix.txt");
    const { rows, log } = memoryLog();
    const result = await run(p, log);
    expect(result).toMatchObject({ kind: "merged", oldSha: cardHead, baseSha: mainHead, main: "main" });
    const head = out(p.path, "rev-parse", "HEAD");
    expect(result.kind === "merged" && result.newSha).toBe(head);
    expect(out(p.path, "rev-parse", "HEAD^1")).toBe(cardHead);
    expect(out(p.path, "rev-parse", "HEAD^2")).toBe(mainHead);
    expect(out(p.path, "log", "-1", "--format=%an <%ae>|%cn|%s")).toBe(
      `Aftermath <noreply@aftermath.local>|Aftermath|${mergeMainMessage("main", p.branch)}`,
    );
    // The tree has main's change, and nothing is left uncommitted.
    expect(out(p.path, "show", "HEAD:hotfix.txt")).toBe("hotfix.txt");
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ref: `refs/heads/${p.branch}`, oldSha: cardHead, newSha: head, reason: "card-sync:c1" });
    // Main itself never moved.
    expect(out(p.root, "rev-parse", "HEAD")).toBe(mainHead);
  });

  test("the new base is handed to onMoved inside the move (a caller's timeout never loses it)", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    const mainHead = commit(p.root, "hotfix.txt");
    const { log } = memoryLog();
    const seen: string[] = [];
    const result = await run(p, log, p.base, { onMoved: (b) => Effect.sync(() => void seen.push(b)) });
    expect(result.kind).toBe("merged");
    expect(seen).toEqual([mainHead]);
  });

  test("a conflict moves nothing", async () => {
    const p = await project();
    const cardHead = commit(p.path, "shared.txt", "card\n");
    const mainHead = commit(p.root, "shared.txt", "main\n");
    const { rows, log } = memoryLog();
    expect(await run(p, log)).toEqual({ kind: "conflict", main: "main", mainSha: mainHead });
    expect(out(p.path, "rev-parse", "HEAD")).toBe(cardHead);
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(rows).toEqual([]);
  });

  // Harness 2026-12-15: a sandboxed agent's `git merge` failed with "cannot create directory at
  // '.github': Operation not permitted" when main added .github/workflows. The harness now begins
  // the merge outside the sandbox for an In progress run, so only the conflicts are left to it.
  test("a conflict in an In progress run: the harness begins the merge, main's .github/workflows already on disk", async () => {
    const p = await project();
    const cardHead = commit(p.path, "shared.txt", "card\n");
    mkdirSync(join(p.root, ".github/workflows"), { recursive: true });
    writeFileSync(join(p.root, ".github/workflows/release.yml"), "on: push\n");
    git(p.root, "add", ".github");
    git(p.root, "commit", "-q", "-m", "workflows");
    const mainHead = commit(p.root, "shared.txt", "main\n");
    const { rows, log } = memoryLog();
    const result = await run(p, log, p.base, { startConflictedMerge: true });
    expect(result).toEqual({ kind: "conflict", main: "main", mainSha: mainHead, started: true });
    // The branch did not move; the merge is in progress with main's guarded files written.
    expect(out(p.path, "rev-parse", "HEAD")).toBe(cardHead);
    expect(out(p.path, "rev-parse", "MERGE_HEAD")).toBe(mainHead);
    expect(readFileSync(join(p.path, ".github/workflows/release.yml"), "utf8")).toBe("on: push\n");
    expect(out(p.path, "diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
    expect(rows).toEqual([]);
    // The run's note tells the agent to resolve and commit, not to merge again.
    const step = cardSyncStep("work", result);
    expect(step.note).toBe(startedConflictNote("main", mainHead));
    expect(step.note).not.toContain(`Run \`git merge`);
    // A requeued run finds the merge still in progress: nothing saved over it, the same note.
    expect(await run(p, log, p.base, { startConflictedMerge: true })).toEqual({ kind: "conflict", main: "main", mainSha: mainHead, started: true });
    expect(out(p.path, "rev-parse", "HEAD")).toBe(cardHead);
    // The agent resolves and commits: the branch holds main.
    writeFileSync(join(p.path, "shared.txt"), "both\n");
    git(p.path, "add", "shared.txt");
    git(p.path, "commit", "-q", "--no-edit");
    expect(out(p.path, "rev-parse", "HEAD^2")).toBe(mainHead);
  });

  test("the begun merge is uninterruptible: interrupted while git writes main's files, it still finishes with MERGE_HEAD", async () => {
    const p = await project();
    const cardHead = commit(p.path, "shared.txt", "card\n");
    // Enough of main's files that git is still writing them when the interrupt comes.
    mkdirSync(join(p.root, "many"));
    for (let i = 0; i < 2000; i += 1) writeFileSync(join(p.root, "many", `f${i}.txt`), `${i}\n`);
    git(p.root, "add", "many");
    git(p.root, "commit", "-q", "-m", "many");
    commit(p.root, "other.txt", "main\n");
    const mainHead = commit(p.root, "shared.txt", "main\n");
    const { log } = memoryLog();
    await Effect.runPromise(
      Effect.gen(function* () {
        const locked = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          updateCardFromMain({
            projectId: "p",
            cardId: "c1",
            root: p.root,
            worktree: { path: p.path, branch: p.branch, baseRef: "main", baseSha: p.base },
            moves: log,
            startConflictedMerge: true,
            // The caller's timeout fires just after the lock is taken, while git runs.
            withGit: (effect) => Deferred.succeed(locked, undefined).pipe(Effect.andThen(effect)),
          }),
        );
        yield* Deferred.await(locked);
        yield* Effect.sleep("40 millis");
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(out(p.path, "rev-parse", "HEAD")).toBe(cardHead);
    expect(out(p.path, "rev-parse", "MERGE_HEAD")).toBe(mainHead);
    expect(readFileSync(join(p.path, "other.txt"), "utf8")).toBe("main\n");
    expect(readFileSync(join(p.path, "many/f1999.txt"), "utf8")).toBe("1999\n");
  });

  test("a conflict in a Review or Test run (no startConflictedMerge) leaves the worktree alone", async () => {
    const p = await project();
    commit(p.path, "shared.txt", "card\n");
    const mainHead = commit(p.root, "shared.txt", "main\n");
    const { log } = memoryLog();
    expect(await run(p, log, p.base, { startConflictedMerge: false })).toEqual({ kind: "conflict", main: "main", mainSha: mainHead });
    expect(out(p.path, "status", "--porcelain")).toBe("");
  });

  test("uncommitted product changes: saved as a commit of their own, then main is merged (2026-12-12)", async () => {
    const p = await project();
    const cardHead = commit(p.path, "card.txt");
    const mainHead = commit(p.root, "hotfix.txt");
    writeFileSync(join(p.path, "wip.ts"), "export {};\n");
    writeFileSync(join(p.path, "card.txt"), "card, edited\n");
    const { rows, log } = memoryLog();
    const saved: Array<{ sha: string; files: number }> = [];
    const result = await Effect.runPromise(
      updateCardFromMain({
        projectId: "p",
        cardId: "c1",
        root: p.root,
        worktree: { path: p.path, branch: p.branch, baseRef: "main", baseSha: p.base },
        moves: log,
        withGit: (effect) => effect,
        onSaved: (sha, files) => Effect.sync(() => void saved.push({ sha, files })),
      }),
    );
    expect(result).toMatchObject({ kind: "merged", baseSha: mainHead });
    // The save commit: the card's old head is its parent, it holds the leftovers, and it is recoverable.
    expect(saved).toHaveLength(1);
    expect(saved[0]?.files).toBe(2);
    const savedSha = saved[0]?.sha ?? "";
    expect(out(p.path, "rev-parse", `${savedSha}^`)).toBe(cardHead);
    expect(out(p.path, "log", "-1", "--format=%s", savedSha)).toBe("Aftermath: save uncommitted changes before updating from main");
    expect(out(p.path, "show", `${savedSha}:wip.ts`)).toBe("export {};");
    // Then main merged on top of it: nothing left uncommitted, nothing lost.
    expect(out(p.path, "rev-parse", "HEAD^1")).toBe(savedSha);
    expect(out(p.path, "rev-parse", "HEAD^2")).toBe(mainHead);
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(out(p.path, "show", "HEAD:card.txt")).toBe("card, edited");
    expect(rows[0]).toMatchObject({ oldSha: savedSha, reason: "card-sync:c1" });
    expect(savedUncommittedLine(savedSha, 2)).toBe(`Saved the worktree's uncommitted changes (2 files) as commit ${savedSha.slice(0, 7)} before updating from main`);
  });

  test("uncommitted changes and a conflict with main: the leftovers are saved, the conflict reported, nothing else moved", async () => {
    const p = await project();
    commit(p.path, "shared.txt", "card\n");
    const mainHead = commit(p.root, "shared.txt", "main\n");
    writeFileSync(join(p.path, "wip.ts"), "export {};\n");
    const { rows, log } = memoryLog();
    expect(await run(p, log)).toEqual({ kind: "conflict", main: "main", mainSha: mainHead });
    expect(out(p.path, "log", "-1", "--format=%s")).toBe("Aftermath: save uncommitted changes before updating from main");
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(rows).toEqual([]);
  });

  test("mainAheadOf: main's commit the branch lacks, null once it has it", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    const ahead = (q: typeof p) => Effect.runPromise(mainAheadOf({ root: q.root, worktreePath: q.path, baseRef: "main" }));
    expect(await ahead(p)).toBeNull();
    const mainHead = commit(p.root, "hotfix.txt");
    expect(await ahead(p)).toEqual({ main: "main", mainSha: mainHead });
    const { log } = memoryLog();
    expect((await run(p, log)).kind).toBe("merged");
    expect(await ahead(p)).toBeNull();
    // Another branch checked out in the project: not main, nothing to tell.
    expect(await Effect.runPromise(mainAheadOf({ root: p.root, worktreePath: p.path, baseRef: "develop" }))).toBeNull();
  });

  test("only e2e/artifacts output in the tree: still merged", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    commit(p.root, "hotfix.txt");
    mkdirSync(join(p.path, "e2e", "artifacts"), { recursive: true });
    writeFileSync(join(p.path, "e2e", "artifacts", "trace.txt"), "x\n");
    const { log } = memoryLog();
    expect((await run(p, log)).kind).toBe("merged");
  });

  test("the branch already has main (its agent merged it): only the base catches up", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    const mainHead = commit(p.root, "hotfix.txt");
    git(p.path, "merge", "-q", "--no-edit", mainHead);
    const { rows, log } = memoryLog();
    expect(await run(p, log)).toEqual({ kind: "base-moved", baseSha: mainHead });
    expect(rows).toEqual([]);
  });

  test("undo: the branch and its base go back; a second start after the undo leaves it alone until main moves", async () => {
    const p = await project();
    const cardHead = commit(p.path, "card.txt");
    commit(p.root, "hotfix.txt");
    const { rows, log } = memoryLog();
    expect((await run(p, log)).kind).toBe("merged");
    const last = rows.at(-1);
    if (last === undefined) throw new Error("no move");
    const undone = await Effect.runPromise(undoCardSync("p", p.root, last, p.path, log));
    expect(undone.outcome).toMatchObject({ kind: "undone", toSha: cardHead });
    expect(undone.base).toBe(p.base);
    expect(out(p.path, "rev-parse", "HEAD")).toBe(cardHead);
    expect(rows.at(-1)).toMatchObject({ reason: "undo", newSha: cardHead });
    expect(await run(p, log)).toEqual({ kind: "skipped", reason: "its last update from main was undone" });
  });

  test("another card's update after an undo does not end this card's hold", async () => {
    const p = await project();
    commit(p.path, "card.txt");
    commit(p.root, "hotfix.txt");
    const { rows, log } = memoryLog();
    expect((await run(p, log)).kind).toBe("merged");
    const last = rows.at(-1);
    if (last === undefined) throw new Error("no move");
    expect((await Effect.runPromise(undoCardSync("p", p.root, last, p.path, log))).outcome.kind).toBe("undone");
    // Another card's branch updated from main: now the project's newest move.
    rows.push({ id: rows.length + 1, at: 0, projectId: "p", ref: "refs/heads/aftermath/other", oldSha: "a".repeat(40), newSha: "b".repeat(40), reason: "card-sync:c2" });
    expect(await run(p, log)).toEqual({ kind: "skipped", reason: "its last update from main was undone" });
  });

  test("the hold after an undo ends once main moves on: the next start merges the new main", async () => {
    const p = await project();
    const cardHead = commit(p.path, "card.txt");
    commit(p.root, "hotfix.txt");
    const { rows, log } = memoryLog();
    expect((await run(p, log)).kind).toBe("merged");
    const last = rows.at(-1);
    if (last === undefined) throw new Error("no move");
    expect((await Effect.runPromise(undoCardSync("p", p.root, last, p.path, log))).outcome.kind).toBe("undone");
    expect(await run(p, log)).toEqual({ kind: "skipped", reason: "its last update from main was undone" });
    const newMain = commit(p.root, "hotfix2.txt");
    expect(await run(p, log)).toMatchObject({ kind: "merged", oldSha: cardHead, baseSha: newMain });
  });
});
