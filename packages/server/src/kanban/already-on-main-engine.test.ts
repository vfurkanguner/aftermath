import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import { alreadyMergedRefusal, KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { alreadyMergedLine } from "./merge-queue.js";

/*
 * Harness 2026-12-14 (cards 019998a8, 324a5b2d): a card whose fix reached main through another
 * card. Moved into Code Review, its branch has no net diff against main: the review run never
 * starts a turn (none could approve it), and the card closes as already on main in Done, naming
 * the main commit its progress note named, with no review-error and no merge state.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Every chat call fails loudly: no review turn may start here. */
const stub = <T>(): T =>
  new Proxy(
    {},
    {
      get: (_t, key) =>
        key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.die(new Error(`chat used: ${String(key)}`)),
    },
  ) as T;
const quiet = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void) }) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, quiet<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, quiet<ThreadHub["Service"]>()),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

gitTest("a card in Code Review whose fix is already on main closes as already on main, with no review", { timeout: 60_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "already-on-main-")));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo = join(proj, ".aftermath", "worktrees", "t");
  // The card's own fix…
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
  git(repo, "commit", "-qam", "fix a");
  // …and the same fix landing on main through another card (another commit).
  writeFileSync(join(proj, "app.ts"), "export const a = 2;\n");
  git(proj, "commit", "-qam", "other card: fix a");
  const mainFix = git(proj, "rev-parse", "HEAD");

  const db = dbLayer(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "fix a",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Threads.insert({ id: "thread-1", projectId: project.id, title: "fix a", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.setThread("card-1", "thread-1");
      // Its implement run already ran (a move into Review starts a review only for a card that ran).
      yield* CardRuns.insert({
        id: "run-impl",
        cardId: "card-1",
        kind: "first",
        state: "completed",
        fromColumn: "todo",
        fromRank: "a0",
        titleSnapshot: "fix a",
        descriptionSnapshot: "",
        contentRev: 1,
      });
      yield* Cards.setProgress("card-1", `The fix is already on main as ${mainFix.slice(0, 10)} (Tests tab card).`);
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo,
        branch: "aftermath/t",
        baseRef: "main",
        baseSha,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: true }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      yield* engine.move({ cardId: "card-1", toColumn: "review", toIndex: 0, confirmInterrupt: false });
      // The undo window (5 s), then the run's start.
      let card = Option.getOrNull(yield* Cards.get("card-1"));
      for (let i = 0; i < 400 && card?.column !== "done"; i++) {
        yield* Effect.sleep(50);
        card = Option.getOrNull(yield* Cards.get("card-1"));
      }
      expect(card?.column).toBe("done");
      expect(card?.attention).toBeNull();
      expect(card?.mergeState ?? null).toBeNull();
      const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
      expect(lines).toContain(`Already on main in ${mainFix.slice(0, 9)}: closed as merged, no merge made`);
      // The review run ended before any turn, and nothing failed.
      const runs = yield* CardRuns.listForCard("card-1", 10);
      expect(runs.filter((r) => r.kind === "review").map((r) => [r.state, r.threadId])).toEqual([["cancelled", null]]);
    }).pipe(Effect.scoped, Effect.provide(db)),
  );
});

/*
 * AFT-581: a card whose own commits are already in the base branch (its branch merged by hand, or
 * its commit cherry-picked) closes as already merged: in Review or Test, no review or test run
 * starts a turn, and the activity names the base commit that holds the work. A card with no commit
 * of its own is never closed this way (AFT-565's needs-decision is its path).
 */
type Repo = { readonly proj: string; readonly repo: string; readonly baseSha: string };

/** A project with a card worktree (`aftermath/t`); `prepare` shapes main and the card's branch. */
const scenario = async (
  name: string,
  /** Returns the base the card's row records, when not the branch's start (an update moved it). */
  prepare: (r: Repo) => string | void,
  toColumn: "review" | "test",
  check: (r: {
    readonly repo: Repo;
    readonly card: Cards.CardRow | null;
    readonly lines: ReadonlyArray<string>;
    readonly runs: ReadonlyArray<CardRuns.CardRunRow>;
  }) => void,
  waitFor: (card: Cards.CardRow | null, runs: ReadonlyArray<CardRuns.CardRunRow>) => boolean,
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `already-merged-${name}-`)));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo: Repo = { proj, repo: join(proj, ".aftermath", "worktrees", "t"), baseSha };
  const recorded = prepare(repo) ?? baseSha;

  const db = dbLayer(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "fix a",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Threads.insert({ id: "thread-1", projectId: project.id, title: "fix a", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.setThread("card-1", "thread-1");
      yield* CardRuns.insert({
        id: "run-impl",
        cardId: "card-1",
        kind: "first",
        state: "completed",
        fromColumn: "todo",
        fromRank: "a0",
        titleSnapshot: "fix a",
        descriptionSnapshot: "",
        contentRev: 1,
      });
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo.repo,
        branch: "aftermath/t",
        baseRef: "main",
        baseSha: recorded,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: true }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      yield* engine.move({ cardId: "card-1", toColumn, toIndex: 0, confirmInterrupt: false });
      // The undo window (5 s), then the run's start.
      let card = Option.getOrNull(yield* Cards.get("card-1"));
      let runs = yield* CardRuns.listForCard("card-1", 10);
      for (let i = 0; i < 400 && !waitFor(card, runs); i++) {
        yield* Effect.sleep(50);
        card = Option.getOrNull(yield* Cards.get("card-1"));
        runs = yield* CardRuns.listForCard("card-1", 10);
      }
      const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
      check({ repo, card, lines, runs });
    }).pipe(Effect.scoped, Effect.provide(db)),
  );
};

/** The card's own fix, committed on its branch. */
const cardFix = (r: Repo) => {
  writeFileSync(join(r.repo, "app.ts"), "export const a = 2;\n");
  git(r.repo, "commit", "-qam", "fix a");
};

const closedAsMerged = (kind: "review" | "test", holder: () => string) => (r: {
  readonly card: Cards.CardRow | null;
  readonly lines: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<CardRuns.CardRunRow>;
}) => {
  expect(r.card?.column).toBe("done");
  expect(r.card?.attention).toBeNull();
  expect(r.lines).toContain(`Already on main in ${holder().slice(0, 9)}: closed as merged, no merge made`);
  // The run ended before any turn (no chat), and nothing failed.
  expect(r.runs.filter((x) => x.kind === kind).map((x) => [x.state, x.threadId])).toEqual([["cancelled", null]]);
};

const isDone = (card: Cards.CardRow | null) => card?.column === "done";

gitTest("AFT-581: a card in Review whose branch was merged into main by hand closes as merged, with no review", { timeout: 60_000 }, async () => {
  let merge = "";
  await scenario(
    "hand",
    (r) => {
      cardFix(r);
      // The owner merged the card's branch by hand (a merge commit on main).
      writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
      git(r.proj, "add", ".");
      git(r.proj, "commit", "-qm", "unrelated work on main");
      git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
      merge = git(r.proj, "rev-parse", "HEAD");
    },
    "review",
    closedAsMerged("review", () => merge),
    isDone,
  );
});

/**
 * The card that locks today (review): its branch merged into main by hand, then an update from main
 * merged main into the branch and moved its recorded base onto main's tip (which already holds the
 * card's commit). The card's diff is empty; its own commit is still found.
 */
const handMergedThenUpdated = (r: Repo): string => {
  cardFix(r);
  writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
  git(r.proj, "add", ".");
  git(r.proj, "commit", "-qm", "unrelated work on main");
  git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
  const merge = git(r.proj, "rev-parse", "HEAD");
  git(r.repo, "merge", "--no-ff", "-q", "-m", "Merge main into aftermath/t", "main");
  return merge;
};

/**
 * Review round 3: merged by hand with git's default fast-forward (`git merge aftermath/t` on main
 * still at the fork point): main's first-parent line is now the card's. Its branch's reflog says it
 * made that commit itself, so it is the card's own (unlike a branch fast-forwarded onto main).
 */
const handFastForward = (r: Repo): string => {
  cardFix(r);
  git(r.proj, "merge", "--ff-only", "-q", "aftermath/t");
  return git(r.repo, "rev-parse", "HEAD");
};

gitTest("AFT-581: a card in Review whose branch main fast-forwarded onto by hand closes as merged, naming its own commit", { timeout: 60_000 }, async () => {
  let fix = "";
  await scenario(
    "hand-ff",
    (r) => {
      fix = handFastForward(r);
    },
    "review",
    closedAsMerged("review", () => fix),
    isDone,
  );
});

gitTest("AFT-581: Mark merged and close closes a card whose branch main fast-forwarded onto by hand", { timeout: 60_000 }, async () => {
  let fix = "";
  await inReview(
    "owner-hand-ff",
    (r) => {
      fix = handFastForward(r);
    },
    (engine) =>
      Effect.gen(function* () {
        expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "closed", base: "main" });
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(`Already on main in ${fix.slice(0, 9)}: closed as merged, no merge made`);
      }),
  );
});

gitTest("AFT-581: a card whose branch was merged by hand and then updated from main (its base on main) closes as merged", { timeout: 60_000 }, async () => {
  let merge = "";
  await scenario(
    "hand-updated",
    (r) => {
      merge = handMergedThenUpdated(r);
      return merge;
    },
    "review",
    closedAsMerged("review", () => merge),
    isDone,
  );
});

gitTest("AFT-581: a card in Review whose commit was cherry-picked onto main closes as merged, with no review", { timeout: 60_000 }, async () => {
  let picked = "";
  await scenario(
    "pick",
    (r) => {
      cardFix(r);
      writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
      git(r.proj, "add", ".");
      git(r.proj, "commit", "-qm", "unrelated work on main");
      git(r.proj, "cherry-pick", "aftermath/t");
      picked = git(r.proj, "rev-parse", "HEAD");
    },
    "review",
    closedAsMerged("review", () => picked),
    isDone,
  );
});

gitTest("AFT-581: a card in Test whose branch was merged by hand closes as merged, with no test run", { timeout: 60_000 }, async () => {
  let merge = "";
  await scenario(
    "test",
    (r) => {
      cardFix(r);
      git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
      merge = git(r.proj, "rev-parse", "HEAD");
    },
    "test",
    closedAsMerged("test", () => merge),
    isDone,
  );
});

gitTest("AFT-581: a branch with nothing of its own fast-forwarded onto main is never closed as merged", { timeout: 60_000 }, async () => {
  await scenario(
    "ff-none",
    (r) => {
      // Main moved on; the agent ran `git merge main` on its empty branch (a fast-forward).
      writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
      git(r.proj, "add", ".");
      git(r.proj, "commit", "-qm", "unrelated work on main");
      git(r.repo, "merge", "--ff-only", "-q", "main");
    },
    "review",
    (r) => {
      expect(r.card?.column).toBe("review");
      expect(r.lines.some((l) => l.startsWith("Already on"))).toBe(false);
      expect(r.runs.filter((x) => x.kind === "review").map((x) => x.state)).not.toContain("cancelled");
    },
    (_card, runs) => runs.some((x) => x.kind === "review" && x.state !== "pending" && x.state !== "queued"),
  );
});

gitTest("AFT-581: a card with no commit of its own is never closed as merged", { timeout: 60_000 }, async () => {
  await scenario(
    "none",
    (r) => {
      // Main moved on; the card's branch has nothing of its own.
      writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
      git(r.proj, "add", ".");
      git(r.proj, "commit", "-qm", "unrelated work on main");
    },
    "review",
    (r) => {
      expect(r.card?.column).toBe("review");
      expect(r.lines.some((l) => l.startsWith("Already on"))).toBe(false);
      // The review went on to its turn (the stub chat fails it): it was not cancelled as merged.
      expect(r.runs.filter((x) => x.kind === "review").map((x) => x.state)).not.toContain("cancelled");
    },
    (_card, runs) => runs.some((x) => x.kind === "review" && x.state !== "pending" && x.state !== "queued"),
  );
});

/** A card already sitting in Code Review (its review ended asking for changes), then `act`. */
const inReview = async (
  name: string,
  prepare: (r: Repo) => string | void,
  act: (engine: KanbanEngine["Service"], r: Repo) => Effect.Effect<void, unknown, unknown>,
  /** AFT-605: the column the card sits in (Code Review by default). */
  column: Cards.CardRow["column"] = "review",
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `already-merged-${name}-`)));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo: Repo = { proj, repo: join(proj, ".aftermath", "worktrees", "t"), baseSha };
  const recorded = prepare(repo) ?? baseSha;
  const db = dbLayer(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column,
        rank: "a0",
        title: "fix a",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Threads.insert({ id: "thread-1", projectId: project.id, title: "fix a", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.setThread("card-1", "thread-1");
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo.repo,
        branch: "aftermath/t",
        baseRef: "main",
        baseSha: recorded,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: true }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      yield* act(engine, repo);
    }).pipe(Effect.scoped, Effect.provide(db)) as Effect.Effect<void>,
  );
};

const ownerChat = (expectFrom: Cards.CardRow["column"]) =>
  ({ expectFrom, forOwner: true, callerThreadId: "t-owner", callerTurnId: "turn-1", caller: "local", depth: 0, label: "Claude" }) as never;

gitTest("AFT-581: the owner's chat moves a card in Review whose branch was merged by hand to Done (Mark merged and close)", { timeout: 60_000 }, async () => {
  let merge = "";
  await inReview(
    "owner-move",
    (r) => {
      cardFix(r);
      git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
      merge = git(r.proj, "rev-parse", "HEAD");
    },
    (engine) =>
      Effect.gen(function* () {
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, agent: ownerChat("review") });
        const card = Option.getOrNull(yield* Cards.get("card-1"));
        expect(card?.column).toBe("done");
        expect(card?.mergeState ?? null).toBeNull();
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(`Already on main in ${merge.slice(0, 9)}: closed as merged, no merge made`);
        // No review or test run was started for it.
        expect((yield* CardRuns.listForCard("card-1", 10)).length).toBe(0);
      }),
  );
});

gitTest("AFT-581: Mark merged and close closes the locked card (merged by hand, then updated from main)", { timeout: 60_000 }, async () => {
  let merge = "";
  await inReview(
    "owner-updated",
    (r) => {
      merge = handMergedThenUpdated(r);
      return merge;
    },
    (engine) =>
      Effect.gen(function* () {
        expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "closed", base: "main" });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(`Already on main in ${merge.slice(0, 9)}: closed as merged, no merge made`);
      }),
  );
});

gitTest("AFT-581: the owner's drag of a card in Review whose branch was merged by hand to Done closes it as merged", { timeout: 60_000 }, async () => {
  let merge = "";
  await inReview(
    "owner-drag",
    (r) => {
      cardFix(r);
      git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
      merge = git(r.proj, "rev-parse", "HEAD");
    },
    (engine) =>
      Effect.gen(function* () {
        // As the board's MoveCard sends the app's own drag: no actor, not a remote owner.
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, actorIsOwner: false });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(`Already on main in ${merge.slice(0, 9)}: closed as merged, no merge made`);
      }),
  );
});

gitTest("AFT-581: Mark merged and close is refused for a card in Review whose work is not in its base", { timeout: 60_000 }, async () => {
  await inReview("owner-refused", cardFix, (engine) =>
    Effect.gen(function* () {
      const result = yield* engine.closeAlreadyMerged("card-1");
      expect(result).toEqual({ kind: "refused", reason: alreadyMergedRefusal("main") });
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("review");
    }),
  );
});

gitTest("AFT-581: Mark merged and close closes a card in Review whose commit was cherry-picked onto main", { timeout: 60_000 }, async () => {
  await inReview(
    "owner-pick",
    (r) => {
      cardFix(r);
      writeFileSync(join(r.proj, "other.ts"), "export const o = 1;\n");
      git(r.proj, "add", ".");
      git(r.proj, "commit", "-qm", "unrelated work on main");
      git(r.proj, "cherry-pick", "aftermath/t");
    },
    (engine) =>
      Effect.gen(function* () {
        expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "closed", base: "main" });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
      }),
  );
});

/*
 * AFT-605 (broworks BRO-6, BRO-15): a card hand-merged while it sat in In progress or Test could not
 * be closed from the owner's chat (the move was refused for want of an approved review), and only
 * the card's menu got it out. Now it closes as merged from any column before Merge, with the Merge
 * column's own "Already on main" line.
 */
const handMerged = (r: Repo): string => {
  cardFix(r);
  git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
  return git(r.proj, "rev-parse", "HEAD");
};

gitTest("AFT-605: the owner's chat moves a hand-merged card in In progress to Done (Mark merged and close)", { timeout: 60_000 }, async () => {
  let merge = "";
  await inReview(
    "owner-move-in-progress",
    (r) => {
      merge = handMerged(r);
    },
    (engine) =>
      Effect.gen(function* () {
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, agent: ownerChat("in_progress") });
        const card = Option.getOrNull(yield* Cards.get("card-1"));
        expect(card?.column).toBe("done");
        expect(card?.mergeState ?? null).toBeNull();
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(alreadyMergedLine("main", merge));
        expect((yield* CardRuns.listForCard("card-1", 10)).length).toBe(0);
      }),
    "in_progress",
  );
});

gitTest("AFT-605: the owner's chat moves a hand-merged card in Test to Done, with the Merge column's line", { timeout: 60_000 }, async () => {
  let merge = "";
  await inReview(
    "owner-move-test",
    (r) => {
      merge = handMerged(r);
    },
    (engine) =>
      Effect.gen(function* () {
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, agent: ownerChat("test") });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
        const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
        expect(lines).toContain(alreadyMergedLine("main", merge));
      }),
    "test",
  );
});

gitTest("AFT-605: Mark merged and close closes a hand-merged card in To do; one not on main stays", { timeout: 60_000 }, async () => {
  await inReview(
    "owner-todo",
    handMerged,
    (engine) =>
      Effect.gen(function* () {
        expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "closed", base: "main" });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
      }),
    "todo",
  );
  await inReview(
    "owner-in-progress-refused",
    cardFix,
    (engine) =>
      Effect.gen(function* () {
        expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "refused", reason: alreadyMergedRefusal("main") });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("in_progress");
      }),
    "in_progress",
  );
});

/*
 * The rule-file gate on work already on main. A card turn can move the live main ref onto its own
 * commit, so "already on main" never says the owner let the card's rule files through: every close
 * as merged passes the diff gates, against the main the harness recorded, like any move into Done.
 */
const CARD_WORKFLOW = ".github/workflows/card.yml";

/** The card commits a workflow of its own; main holds the commit, by a move nobody recorded. */
const workflowOnMain = (r: Repo): string => {
  mkdirSync(join(r.repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(r.repo, CARD_WORKFLOW), "on: push\n");
  git(r.repo, "add", CARD_WORKFLOW);
  git(r.repo, "commit", "-qm", "card: workflow");
  git(r.proj, "merge", "--ff-only", "-q", "aftermath/t");
  return git(r.repo, "rev-parse", "HEAD");
};

/** The card is where it was, flagged for the owner with the file named, and nothing closed it. */
const heldForOwner = (column: Cards.CardRow["column"]) =>
  Effect.gen(function* () {
    const card = Option.getOrNull(yield* Cards.get("card-1"));
    expect([card?.column, card?.attention]).toEqual([column, "rule-file"]);
    expect(card?.lastError).toContain(CARD_WORKFLOW);
    const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
    expect(lines.some((l) => l.startsWith("Already on"))).toBe(false);
  });

gitTest("rule files: the owner's drag to Done of a card on main is held for the go-ahead", { timeout: 60_000 }, async () => {
  await inReview("rule-drag", (r) => void workflowOnMain(r), (engine) =>
    Effect.gen(function* () {
      const err = yield* Effect.flip(
        engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, actorIsOwner: false }),
      );
      expect(err).toMatchObject({ _tag: "CardInvalid", reason: "rule-file" });
      yield* heldForOwner("review");
    }),
  );
});

gitTest("rule files: the owner's chat cannot move a card on main to Done past them", { timeout: 60_000 }, async () => {
  await inReview("rule-chat", (r) => void workflowOnMain(r), (engine) =>
    Effect.gen(function* () {
      const err = yield* Effect.flip(
        engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, agent: ownerChat("review") }),
      );
      expect(err).toMatchObject({ _tag: "AgentMoveRefused" });
      expect((err as { message: string }).message).toContain(CARD_WORKFLOW);
      yield* heldForOwner("review");
    }),
  );
});

gitTest("rule files: Mark merged and close is refused until the owner lets them through, then closes", { timeout: 60_000 }, async () => {
  let repo: Repo | null = null;
  await inReview("rule-menu", (r) => {
    workflowOnMain(r);
    repo = r;
  }, (engine) =>
    Effect.gen(function* () {
      const refused = yield* engine.closeAlreadyMerged("card-1");
      expect(refused.kind).toBe("refused");
      expect(refused.kind === "refused" ? refused.reason : "").toContain(CARD_WORKFLOW);
      yield* heldForOwner("review");
      // The owner lets exactly this content through: the close goes on.
      const sha256 = createHash("sha256").update(readFileSync(join(repo!.repo, CARD_WORKFLOW))).digest("hex");
      yield* Cards.setRuleFilesAccepted("card-1", [{ path: CARD_WORKFLOW, sha256 }]);
      expect(yield* engine.closeAlreadyMerged("card-1")).toEqual({ kind: "closed", base: "main" });
      const card = Option.getOrNull(yield* Cards.get("card-1"));
      expect([card?.column, card?.attention]).toEqual(["done", null]);
    }),
  );
});

gitTest("rule files: a card that only merged main's own workflow (recorded) still closes as merged", { timeout: 60_000 }, async () => {
  let main: { readonly from: string; readonly to: string } | null = null;
  await inReview(
    "rule-mains",
    (r) => {
      // Main's workflow, not the card's; then the card's own fix, merged by hand.
      mkdirSync(join(r.proj, ".github", "workflows"), { recursive: true });
      writeFileSync(join(r.proj, ".github", "workflows", "deploy.yml"), "on: push\n");
      git(r.proj, "add", ".github");
      git(r.proj, "commit", "-qm", "owner: deploy workflow");
      main = { from: r.baseSha, to: git(r.proj, "rev-parse", "HEAD") };
      git(r.repo, "merge", "-q", "--no-edit", "main");
      cardFix(r);
      git(r.proj, "merge", "--no-ff", "-q", "-m", "merge the card by hand", "aftermath/t");
    },
    (engine) =>
      Effect.gen(function* () {
        const card = Option.getOrThrow(yield* Cards.get("card-1"));
        yield* GitRefMoves.record({ projectId: card.projectId, ref: "refs/heads/main", oldSha: main!.from, newSha: main!.to, reason: "pull" });
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, actorIsOwner: false });
        expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("done");
      }),
  );
});

gitTest("rule files: a review's start never closes a card on main past them; it stops at the gate", { timeout: 60_000 }, async () => {
  await scenario(
    "rule-review",
    (r) => void workflowOnMain(r),
    "review",
    (r) => {
      expect([r.card?.column, r.card?.attention]).toEqual(["review", "rule-file"]);
      expect(r.card?.lastError).toContain(CARD_WORKFLOW);
      expect(r.lines.some((l) => l.startsWith("Already on"))).toBe(false);
    },
    (card) => card?.column === "done" || card?.attention != null,
  );
});
