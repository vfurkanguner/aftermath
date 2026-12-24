import { PUSH_PREFS_DEFAULT } from "@aftermath/contracts";
import { Duration, Effect, Schedule, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import type { PushTarget } from "../db/push.js";
import type { PushMessage } from "./apns.js";
import { approvalWhat, BOARD_COALESCE_MS, type FlaggedCard, makePushNotifier, type PushNotifierDeps, runPushNotifier } from "./push-notifier.js";

const target = (deviceId: string, accountId: string, isOwner: boolean, prefs = PUSH_PREFS_DEFAULT): PushTarget => ({
  deviceId,
  accountId,
  isOwner,
  token: "a".repeat(64),
  env: "sandbox",
  keySealed: "k",
  prefs,
});

const OWNER_PHONE = target("phone-owner", "owner", true);
const ADA_PHONE = target("phone-ada", "ada", false);

/** p1 is granted to Ada, p2 is not; t1 (card c1) is in p1, t2 in p2. */
const setup = (over: Partial<Omit<PushNotifierDeps, "targets">> & { targets?: readonly PushTarget[]; watching?: Set<string>; flagged?: FlaggedCard[] } = {}) => {
  const sent: Array<{ deviceId: string; message: PushMessage }> = [];
  const flagged = over.flagged ?? [];
  const deps: PushNotifierDeps = {
    host: over.host ?? Effect.succeed({ hostId: "host", hostName: "Mac Studio" }),
    targets: Effect.sync(() => over.targets ?? [OWNER_PHONE, ADA_PHONE]),
    deliver: (t, message) => Effect.sync(() => void sent.push({ deviceId: t.deviceId, message })),
    granted: (_a, isOwner, projectId) => Effect.succeed(isOwner || projectId === "p1"),
    isWatching: (deviceId, threadId) => over.watching?.has(`${deviceId}/${threadId}`) ?? false,
    threadInfo: (threadId) =>
      Effect.succeed(
        threadId === "t1"
          ? { projectId: "p1", projectName: "aftermath", title: "Fix login", cardId: "c1" }
          : threadId === "t2"
            ? { projectId: "p2", projectName: "secret", title: "Hidden", cardId: undefined }
            : undefined,
      ),
    flaggedCards: () => Effect.sync(() => [...flagged]),
    lastReply: () => Effect.succeed("3 files changed.\nAll tests pass."),
    ...(over.ownerPhones === undefined ? {} : { ownerPhones: over.ownerPhones }),
    now: () => 42,
  };
  return { notifier: makePushNotifier(deps), deps, sent, flagged };
};

const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);
const ask = (threadId: string, requestId = "r1") => ({ type: "approval-requested" as const, threadId, requestId, toolName: "Bash", input: { command: "npm test" }, at: 1 });

test("an approval goes to every phone that may see the project, with the request id", async () => {
  const { notifier, sent } = setup();
  await run(notifier.onActivity(ask("t1")));
  expect(sent.map((s) => s.deviceId)).toEqual(["phone-owner", "phone-ada"]);
  expect(sent[0]!.message).toMatchObject({ kind: "approval", requestId: "r1", title: "aftermath · Fix login", body: "Needs approval: Bash `npm test`", hostName: "Mac Studio", cardId: "c1" });
  sent.length = 0;
  // An ungranted project: only the owner's phone hears of it.
  await run(notifier.onActivity(ask("t2", "r2")));
  expect(sent.map((s) => s.deviceId)).toEqual(["phone-owner"]);
});

test("Also on your iPhone off: nothing new for the owner's phone, but a prompt it already has is cleared", async () => {
  let on = true;
  const { notifier, sent } = setup({ ownerPhones: () => on });
  await run(notifier.onActivity(ask("t1")));
  on = false;
  await run(notifier.onActivity(ask("t1", "r2")));
  expect(sent.map((s) => s.deviceId)).toEqual(["phone-owner", "phone-ada", "phone-ada"]);
  await run(notifier.onActivity({ type: "approval-resolved", threadId: "t1", requestId: "r1" }));
  expect(sent.slice(3).map((s) => [s.deviceId, s.message.kind])).toEqual([
    ["phone-owner", "approval-resolved"],
    ["phone-ada", "approval-resolved"],
  ]);
});

test("the approvals switch off: no approval push", async () => {
  const { notifier, sent } = setup({ targets: [target("p", "owner", true, { ...PUSH_PREFS_DEFAULT, approvals: false })] });
  await run(notifier.onActivity(ask("t1")));
  expect(sent).toEqual([]);
});

test("a resolved approval goes only to the phones that got it, as Answered", async () => {
  const { notifier, sent } = setup();
  await run(notifier.onActivity(ask("t2", "r9")));
  sent.length = 0;
  await run(notifier.onActivity({ type: "approval-resolved", threadId: "t2", requestId: "r9" }));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ deviceId: "phone-owner", message: { kind: "approval-resolved", requestId: "r9", body: "Answered" } });
  sent.length = 0;
  // Only once; an unknown request nothing.
  await run(notifier.onActivity({ type: "approval-resolved", threadId: "t2", requestId: "r9" }));
  expect(sent).toEqual([]);
});

test("a finished turn is not pushed to a phone watching the thread", async () => {
  const { notifier, sent } = setup({ watching: new Set(["phone-owner/t1"]) });
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t1", turnId: "u1", outcome: "completed", at: 1 }));
  expect(sent.map((s) => s.deviceId)).toEqual(["phone-ada"]);
  expect(sent[0]!.message).toMatchObject({ kind: "turn-finished", body: "Turn finished: 3 files changed. All tests pass." });
  sent.length = 0;
  // A plain thread's failure (t2: not a card's, not watched; only the owner may see p2).
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t2", turnId: "u2", outcome: "failed", at: 1 }));
  expect(sent.map((s) => [s.deviceId, s.message.kind, s.message.body])).toEqual([["phone-owner", "turn-failed", "Turn failed"]]);
  sent.length = 0;
  // An interrupted turn (the owner's Stop) says nothing.
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t1", turnId: "u3", outcome: "interrupted", interruptReason: "user", at: 1 }));
  expect(sent).toEqual([]);
});

test("a card's attention flag pushes once per set; cleared and set again pushes again; boot flags never", async () => {
  const stuck: FlaggedCard = { cardId: "c1", projectId: "p1", projectName: "aftermath", title: "Fix login", threadId: "t1", attention: "failed" };
  const boot: FlaggedCard = { cardId: "c0", projectId: "p1", projectName: "aftermath", title: "Old", threadId: null, attention: "interrupted" };
  const { notifier, sent, flagged } = setup({ flagged: [boot] });
  await run(notifier.seed);
  await run(notifier.onBoardChange("p1"));
  expect(sent).toEqual([]);
  flagged.push(stuck);
  await run(notifier.onBoardChange("p1"));
  expect(sent.map((s) => [s.deviceId, s.message.kind, s.message.body])).toEqual([
    ["phone-owner", "card-stuck", "Card stuck: Fix login · needs you"],
    ["phone-ada", "card-stuck", "Card stuck: Fix login · needs you"],
  ]);
  sent.length = 0;
  // Still flagged (another reason): no second push.
  flagged[1] = { ...stuck, attention: "tests-failed" };
  await run(notifier.onBoardChange("p1"));
  expect(sent).toEqual([]);
  // Cleared, then set again.
  flagged.splice(1, 1);
  await run(notifier.onBoardChange("p1"));
  flagged.push(stuck);
  await run(notifier.onBoardChange("*"));
  expect(sent).toHaveLength(2);
});

test("a question or a plan is pushed as one that needs the app", async () => {
  const { notifier, sent } = setup({ targets: [OWNER_PHONE] });
  await run(notifier.onActivity({ ...ask("t1", "q1"), toolName: "AskUserQuestion" }));
  await run(notifier.onActivity({ ...ask("t1", "p1"), toolName: "ExitPlanMode" }));
  await run(notifier.onActivity(ask("t1", "b1")));
  expect(sent.map((s) => [s.message.asks, s.message.body])).toEqual([
    ["question", "Asks you a question"],
    ["plan", "Wants you to review its plan"],
    [undefined, "Needs approval: Bash `npm test`"],
  ]);
});

test("a card's failed turn is not pushed: its attention flag is the one push", async () => {
  const { notifier, sent, flagged } = setup({ targets: [OWNER_PHONE] });
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t1", turnId: "u1", outcome: "failed", at: 1 }));
  expect(sent).toEqual([]);
  flagged.push({ cardId: "c1", projectId: "p1", projectName: "aftermath", title: "Fix login", threadId: "t1", attention: "failed" });
  await run(notifier.onBoardChange("p1"));
  expect(sent.map((s) => s.message.kind)).toEqual(["card-stuck"]);
  // A plain thread's failure still is.
  sent.length = 0;
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t2", turnId: "u1", outcome: "failed", at: 1 }));
  expect(sent.map((s) => s.message.kind)).toEqual(["turn-failed"]);
});

test("the watchdog's stuck push is once per card until a turn of it completes, and its later flag adds none", async () => {
  const { notifier, sent, flagged } = setup({ targets: [OWNER_PHONE] });
  const hit = { type: "turn-ended" as const, threadId: "t1", turnId: "u1", outcome: "interrupted" as const, interruptReason: "watchdog-idle", at: 1 };
  await run(notifier.onActivity(hit));
  await run(notifier.onActivity({ ...hit, turnId: "u2" }));
  expect(sent).toHaveLength(1);
  // The board then flags it: the same news, no second push.
  flagged.push({ cardId: "c1", projectId: "p1", projectName: "aftermath", title: "Fix login", threadId: "t1", attention: "failed" });
  await run(notifier.onBoardChange("p1"));
  expect(sent).toHaveLength(1);
  // Cleared, the card works again, and the watchdog hits later: news again.
  flagged.length = 0;
  await run(notifier.onBoardChange("p1"));
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t1", turnId: "u3", outcome: "completed", at: 1 }));
  sent.length = 0;
  await run(notifier.onActivity({ ...hit, turnId: "u4" }));
  expect(sent.map((s) => s.message.kind)).toEqual(["card-stuck"]);
});

test("the watchdog stopping a card's turn is a stuck card", async () => {
  const { notifier, sent } = setup({ targets: [OWNER_PHONE] });
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t1", turnId: "u1", outcome: "interrupted", interruptReason: "watchdog-idle", at: 1 }));
  expect(sent.map((s) => s.message.kind)).toEqual(["card-stuck"]);
  // A thread with no card: nothing.
  sent.length = 0;
  await run(notifier.onActivity({ type: "turn-ended", threadId: "t2", turnId: "u1", outcome: "interrupted", interruptReason: "watchdog-total", at: 1 }));
  expect(sent).toEqual([]);
});

test("no host identity yet: nothing is sent", async () => {
  const { notifier, sent } = setup({ host: Effect.succeed(undefined) });
  await run(notifier.onActivity(ask("t1")));
  expect(sent).toEqual([]);
});

test("a board that never goes quiet still pushes a new flag within a coalescing window", async () => {
  const { deps, sent, flagged } = setup();
  // A busy board: a signal every 50 ms (well inside the 250 ms window) for as long as the test runs.
  const busy = Stream.fromSchedule(Schedule.spaced(Duration.millis(50))).pipe(Stream.map(() => "p1"));
  await run(
    Effect.scoped(
      Effect.gen(function* () {
        yield* runPushNotifier(deps, { activity: Stream.never, boardChanges: busy });
        flagged.push({ cardId: "c1", projectId: "p1", projectName: "aftermath", title: "Fix login", threadId: "t1", attention: "failed" });
        yield* Effect.sleep(Duration.millis(BOARD_COALESCE_MS * 3));
      }),
    ),
  );
  expect(sent.map((s) => s.message.kind)).toEqual(["card-stuck", "card-stuck"]);
});

test("the approval line names the tool and its command", () => {
  expect(approvalWhat("Bash", { command: "npm test\nmore" })).toBe("Bash `npm test`");
  expect(approvalWhat("Write", { file_path: "/a/b.ts" })).toBe("Write `/a/b.ts`");
  expect(approvalWhat("Mystery", 3)).toBe("Mystery");
});

// Metrics 2: the daily board report reaches the owner's phones only (it carries $), once each,
// under the cards switch; with no host nothing goes.
test("the daily report: one push per owner phone with the cards switch on, none to others", async () => {
  const OFF = target("phone-owner-off", "owner", true, { ...PUSH_PREFS_DEFAULT, cards: false });
  const { notifier, sent } = setup({ targets: [OWNER_PHONE, ADA_PHONE, OFF] });
  await run(notifier.boardReport({ title: "Aftermath: 6 merged, 1 stuck", body: "aftermath · $4.20 spent", projectIds: ["p1", "p2"] }));
  expect(sent).toEqual([
    {
      deviceId: "phone-owner",
      message: { kind: "board-report", hostId: "host", hostName: "Mac Studio", title: "Aftermath: 6 merged, 1 stuck", body: "aftermath · $4.20 spent", ts: 42 },
    },
  ]);
  const none = setup({ host: Effect.succeed(undefined) });
  await run(none.notifier.boardReport({ title: "t", body: "b", projectIds: ["p1"] }));
  expect(none.sent).toEqual([]);
});
