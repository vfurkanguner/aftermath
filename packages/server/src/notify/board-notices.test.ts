import { type Board, type BoardCard, NOTIFY_BODY_MAX, type NotifySettings, boardNoticeEnabled } from "@aftermath/contracts";
import { Effect, PubSub, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type BoardNotice, BoardNoticeTracker } from "./board-notices.js";
import { watchBoardNotices } from "./board-notices-watch.js";
import { CARD_MERGE_FAILED_REASON, GIT_BUSY_REASON, LOCAL_CHANGES_REASON, RUN_LIVE_REASON, transientMergeWait } from "../kanban/merge-queue.js";
import { BOARD_NOTICE_TITLES, boardNoticeText } from "./copy.js";

const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  id,
  projectId: "p1",
  column: "in_progress",
  rank: "a0",
  title: `Card ${id}`,
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "acc",
  threadId: `t-${id}`,
  branch: null,
  worktree: "active",
  badge: null,
  failureReason: null,
  waitingFor: null,
  retryAt: null,
  queuePosition: null,
  undoRunId: null,
  undoRemainingMs: null,
  imageCount: 0,
  testsPassed: null,
  liveKind: null,
  createdBy: null,
  dependsOn: [],
  todoWaiting: null,
  merge: null,
  baseBehind: null,
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...over,
});

const board = (cards: ReadonlyArray<BoardCard>, over: Partial<Board> = {}): Board => ({
  projectId: "p1",
  maxRunning: 3,
  runningAll: 0,
  autoPull: false,
  git: null,
  mergePaused: false,
  mergeAuto: true,
  autoRounds: 3,
  cards,
  ...over,
});

const kinds = (notices: ReadonlyArray<BoardNotice>) => notices.map((n) => `${n.kind}:${n.cardId ?? "-"}`);

describe("BoardNoticeTracker: coalesced, at most one per card per state", () => {
  test("a project's first board is taken silently", () => {
    const t = new BoardNoticeTracker();
    expect(t.observe(board([card("a", { badge: "review-error", column: "review" })]))).toEqual([]);
  });

  test("a cancelled (archived) card never notifies: it asks nothing of the owner", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a", { badge: "running" }), card("b", { column: "backlog" })]));
    // `board_stop_card` with `cancel` (a), the owner's Archive (b): both land in Backlog as `cancelled`.
    const cancelled = board([
      card("a", { badge: "cancelled", column: "backlog" }),
      card("b", { badge: "cancelled", column: "backlog" }),
    ]);
    expect(t.observe(cancelled)).toEqual([]);
    expect(t.observe(cancelled)).toEqual([]);
  });

  test("a card that becomes stuck is told once, however often the board is rebuilt", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a", { badge: "running" })]));
    const stuck = board([card("a", { badge: "rounds-exhausted", column: "review", rounds: 3 })]);
    const first = t.observe(stuck);
    expect(first).toEqual([
      {
        kind: "needs-you",
        projectId: "p1",
        cardId: "a",
        threadId: "t-a",
        title: "Card a",
        reason: "Automatic rounds used up (3/3)",
      },
    ]);
    expect(t.observe(stuck)).toEqual([]);
    expect(t.observe(stuck)).toEqual([]);
  });

  test("AFT-565: a card whose agent stopped for the owner's decision is told, with the agent's question", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a", { badge: "running" })]));
    const question = "Keep the old CSV columns, or switch to the new schema?";
    const waiting = board([card("a", { badge: "needs-decision", column: "in_progress", attentionNote: question })]);
    expect(t.observe(waiting)).toEqual([
      { kind: "needs-you", projectId: "p1", cardId: "a", threadId: "t-a", title: "Card a", reason: question },
    ]);
    expect(t.observe(waiting)).toEqual([]);
  });

  test("a new state of the same card is told again; so is the same state after the card left it", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a")]));
    expect(kinds(t.observe(board([card("a", { badge: "review-error", column: "review" })])))).toEqual(["needs-you:a"]);
    // Another state (a rule-file stop): told.
    expect(kinds(t.observe(board([card("a", { badge: "rule-file", column: "review" })])))).toEqual(["needs-you:a"]);
    // The owner resumed it (running): nothing; stuck again later: told again.
    expect(t.observe(board([card("a", { badge: "reviewing", column: "review" })]))).toEqual([]);
    expect(kinds(t.observe(board([card("a", { badge: "rule-file", column: "review" })])))).toEqual(["needs-you:a"]);
  });

  test("a merge is told once; a card first seen merged is not", () => {
    const t = new BoardNoticeTracker();
    const merged = { state: "merged" as const, reason: null, queuedBy: "pipeline" as const, mergedSha: "abc1234", position: null };
    const merging = { ...merged, state: "merging" as const, mergedSha: null };
    t.observe(board([card("a", { column: "merge", merge: merging })]));
    expect(kinds(t.observe(board([card("a", { column: "done", merge: merged }), card("b", { column: "done", merge: merged })])))).toEqual([
      "merged:a",
    ]);
    expect(t.observe(board([card("a", { column: "done", merge: merged })]))).toEqual([]);
  });

  test("the queue: paused, and stuck on a waiting card (not on a card's own live run)", () => {
    const live = "a run of the card is live";
    const t = new BoardNoticeTracker((reason) => reason === live);
    const waiting = (reason: string) => ({ state: "waiting" as const, reason, queuedBy: "pipeline" as const, mergedSha: null, position: 1 });
    t.observe(board([card("a", { column: "merge", merge: waiting(live) })]));
    expect(t.observe(board([card("a", { column: "merge", merge: waiting(live) })]))).toEqual([]);
    const stuck = t.observe(board([card("a", { column: "merge", merge: waiting("git failed (fetch)") })]));
    expect(stuck).toEqual([
      { kind: "queue-failing", projectId: "p1", cardId: "a", threadId: "t-a", title: "Card a", reason: "git failed (fetch)" },
    ]);
    expect(t.observe(board([card("a", { column: "merge", merge: waiting("git failed (fetch)") })]))).toEqual([]);
    // A waiting card that needs the owner itself is told as that, not as the queue.
    const u = new BoardNoticeTracker();
    u.observe(board([card("b", { column: "merge", merge: waiting("queued") })]));
    expect(kinds(u.observe(board([card("b", { column: "merge", badge: "harness-error", merge: waiting("missing tool") })])))).toEqual([
      "needs-you:b",
    ]);
    expect(kinds(t.observe(board([], { mergePaused: true })))).toEqual(["queue-paused:-"]);
    expect(t.observe(board([], { mergePaused: true }))).toEqual([]);
  });

  test("a wait the queue clears by itself is not the queue failing (follow-ups A)", () => {
    expect(transientMergeWait(RUN_LIVE_REASON)).toBe(true);
    expect(transientMergeWait(GIT_BUSY_REASON)).toBe(true);
    expect(transientMergeWait(`${CARD_MERGE_FAILED_REASON}: index.lock exists`)).toBe(true);
    // These wait for the owner (or are git really failing): told.
    expect(transientMergeWait(LOCAL_CHANGES_REASON)).toBe(false);
    expect(transientMergeWait("git failed (fetch)")).toBe(false);
    expect(transientMergeWait(null)).toBe(false);
    const t = new BoardNoticeTracker(transientMergeWait);
    const waiting = (reason: string) => ({ state: "waiting" as const, reason, queuedBy: "pipeline" as const, mergedSha: null, position: 1 });
    t.observe(board([card("a", { column: "merge", merge: { ...waiting("x"), state: "queued" as const, reason: null } })]));
    expect(t.observe(board([card("a", { column: "merge", merge: waiting(GIT_BUSY_REASON) })]))).toEqual([]);
  });

  test("forgetExcept drops the projects that have no cards left", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a")]));
    t.observe(board([card("x", { projectId: "p2" })], { projectId: "p2" }));
    t.forgetExcept(new Set(["p2"]));
    expect(t.size()).toEqual({ projects: 1, cards: 1 });
    // p1 again: its first board is taken silently.
    expect(t.observe(board([card("a", { badge: "failed" })]))).toEqual([]);
  });

  test("projects are tracked apart; a forgotten project starts silently again", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([card("a")]));
    t.observe(board([card("x", { projectId: "p2" })], { projectId: "p2" }));
    expect(kinds(t.observe(board([card("x", { projectId: "p2", badge: "failed" })], { projectId: "p2" })))).toEqual(["needs-you:x"]);
    t.forget("p1");
    expect(t.observe(board([card("a", { badge: "failed" })]))).toEqual([]);
    expect(t.size()).toEqual({ projects: 2, cards: 2 });
  });
});

describe("board notice text and switches", () => {
  test("the title is fixed; the body names the card, the reason and the project", () => {
    expect(boardNoticeText("needs-you", { title: "Fix login", reason: "Tests failed", projectName: "aftermath" })).toEqual({
      title: BOARD_NOTICE_TITLES["needs-you"],
      body: "Fix login: Tests failed · aftermath",
    });
    expect(boardNoticeText("merged", { title: "Fix login", reason: "ignored", projectName: "aftermath" }).body).toBe(
      "Fix login · aftermath",
    );
    expect(boardNoticeText("queue-paused", { title: undefined, reason: undefined, projectName: "aftermath" })).toEqual({
      title: "Merge queue paused",
      body: "aftermath",
    });
    const long = boardNoticeText("needs-you", { title: "x".repeat(400), reason: "y\n".repeat(200), projectName: "p" });
    expect(long.body.length).toBeLessThanOrEqual(NOTIFY_BODY_MAX);
    expect(long.body).not.toContain("\n");
  });

  test("the merged switch mutes merges only; the master switch mutes all", () => {
    const base: NotifySettings = {
      enabled: true,
      approval: true,
      turnCompleted: true,
      turnFailed: true,
      sound: true,
      when: "background-or-hidden",
    };
    expect(boardNoticeEnabled(base, "merged")).toBe(true);
    expect(boardNoticeEnabled(base, "needs-you")).toBe(true);
    expect(boardNoticeEnabled({ ...base, boardMerged: false }, "merged")).toBe(false);
    expect(boardNoticeEnabled({ ...base, boardMerged: false }, "needs-you")).toBe(true);
    expect(boardNoticeEnabled({ ...base, boardNeedsYou: false }, "queue-failing")).toBe(false);
    expect(boardNoticeEnabled({ ...base, enabled: false }, "needs-you")).toBe(false);
  });
});

describe("watchBoardNotices", () => {
  test("a failed read of the projects keeps the changes for the next pass (follow-ups A)", async () => {
    const boards = new Map<string, Board>([["p1", board([card("a")])]]);
    const sent: BoardNotice[] = [];
    let failProjects = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* PubSub.unbounded<string>();
          yield* watchBoardNotices({
            signals: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
            all: "*",
            projectsWithCards: Effect.suspend(() => (failProjects ? Effect.fail("SQLITE_BUSY") : Effect.succeed(["p1"]))),
            snapshot: (projectId) => Effect.sync(() => boards.get(projectId) as Board),
            notify: (n) => Effect.sync(() => void sent.push(n)),
            tracker: new BoardNoticeTracker(),
            throttleMs: 20,
            log: () => Effect.void,
          });
          boards.set("p1", board([card("a", { badge: "rounds-exhausted", column: "review", rounds: 3 })]));
          failProjects = true;
          yield* PubSub.publish(hub, "p1");
          yield* Effect.sleep("80 millis");
          expect(sent).toEqual([]);
          // The read works again; a change elsewhere wakes the watch: p1's change is still told.
          failProjects = false;
          yield* PubSub.publish(hub, "p2");
          yield* Effect.sleep("80 millis");
          expect(kinds(sent)).toEqual(["needs-you:a"]);
        }),
      ),
    );
  });

  test("reads the changed boards once per burst and sends what the tracker says", async () => {
    const boards = new Map<string, Board>([["p1", board([card("a")])], ["p2", board([], { projectId: "p2" })]]);
    const reads: string[] = [];
    const sent: BoardNotice[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* PubSub.unbounded<string>();
          yield* watchBoardNotices({
            signals: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
            all: "*",
            projectsWithCards: Effect.succeed(["p1"]),
            snapshot: (projectId) =>
              Effect.sync(() => {
                reads.push(projectId);
                return boards.get(projectId) as Board;
              }),
            notify: (n) => Effect.sync(() => void sent.push(n)),
            tracker: new BoardNoticeTracker(),
            throttleMs: 20,
            log: () => Effect.void,
          });
          // The first pass read every project with cards (p2 has none), silently.
          expect(reads).toEqual(["p1"]);
          boards.set("p1", board([card("a", { badge: "failed" })]));
          yield* PubSub.publish(hub, "p1");
          yield* PubSub.publish(hub, "p1");
          yield* PubSub.publish(hub, "p2");
          yield* Effect.sleep("100 millis");
          expect(reads).toEqual(["p1", "p1"]);
          expect(kinds(sent)).toEqual(["needs-you:a"]);
        }),
      ),
    );
  });
});

describe("Goals 3: an automatically applied plan is told once", () => {
  const goal = (plan?: BoardCard["plan"]) =>
    card("g", { kind: "goal", column: "backlog", threadId: "t-g", ...(plan === undefined ? {} : { plan }) });
  test("auto-applied: one goal-planned notice naming the cards; a draft or the owner's Approve: none", () => {
    const t = new BoardNoticeTracker();
    t.observe(board([goal()]));
    expect(t.observe(board([goal({ state: "draft", cards: 2, appliedBy: null, updatedAt: "1" })]))).toEqual([]);
    expect(t.observe(board([goal({ state: "applied", cards: 2, appliedBy: "owner", updatedAt: "2" })]))).toEqual([]);
    const auto = goal({ state: "applied", cards: 3, appliedBy: "auto", updatedAt: "3" });
    const told = t.observe(board([auto]));
    expect(kinds(told)).toEqual(["goal-planned:g"]);
    expect(told[0]!.reason).toBe("3 cards added to To do");
    // The same plan again (a rebuilt board): not told twice.
    expect(t.observe(board([auto]))).toEqual([]);
    expect(boardNoticeText("goal-planned", { title: "Card g", reason: "3 cards added to To do", projectName: "p" }).title).toBe(
      BOARD_NOTICE_TITLES["goal-planned"],
    );
  });
});

describe("card fields: an urgent card that stalls", () => {
  test("is told once per reason; a medium card waiting is not; one needing the owner is a needs-you notice", () => {
    const tracker = new BoardNoticeTracker();
    tracker.observe(board([card("u", { column: "todo", priority: "urgent" }), card("m", { column: "todo" })]));
    const waiting = { kind: "rate-limit", resetsAt: "2026-12-12T13:00:00.000Z" } as const;
    const stalled = tracker.observe(
      board([card("u", { column: "todo", priority: "urgent", todoWaiting: waiting }), card("m", { column: "todo", todoWaiting: waiting })]),
    );
    expect(kinds(stalled)).toEqual(["urgent-stalled:u"]);
    expect(stalled[0]!.reason).toBe("Urgent: its account is rate limited");
    // Still stalled for the same reason: not told again.
    expect(tracker.observe(board([card("u", { column: "todo", priority: "urgent", todoWaiting: waiting })]))).toEqual([]);
    const failed = tracker.observe(board([card("u", { column: "in_progress", priority: "urgent", badge: "failed" })]));
    expect(kinds(failed)).toEqual(["needs-you:u"]);
    expect(BOARD_NOTICE_TITLES["urgent-stalled"]).toBe("An urgent card is stalled");
  });
});
