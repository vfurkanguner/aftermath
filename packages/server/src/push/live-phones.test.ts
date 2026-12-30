import { LIVE_PREFS_DEFAULT, type LivePrefs, QUESTION_TOOL } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import type { LiveTarget } from "../db/push-live.js";
import type { LiveMessage } from "./apns.js";
import { ENDED_SHOWN_MS, stepOf } from "./glance.js";
import { LIVE_AFTER_MS, LIVE_AGAIN_MS, LIVE_LEFT_MS, makeLivePhones } from "./live-phones.js";
import type { DeliveryOutcome } from "./push-service.js";

const START = "5".repeat(64);
const phone = (deviceId: string, isOwner = true, prefs: Partial<LivePrefs> = {}): LiveTarget => ({
  deviceId,
  accountId: isOwner ? "owner" : "ada",
  isOwner,
  env: "production",
  deviceToken: "d".repeat(64),
  keySealed: "k",
  startToken: START,
  token: null,
  prefs: { ...LIVE_PREFS_DEFAULT, ...prefs },
});

/** p1 is granted to Ada; `private` is not shared with anyone, `card` is a card's thread. */
const setup = (targets: LiveTarget[] = [phone("mine")]) => {
  const state = { now: 1_000_000, sent: [] as { to: string; token: string; message: LiveMessage }[], outcome: "sent" as DeliveryOutcome, watching: false, ownerPhones: true, step: null as ReturnType<typeof stepOf> };
  const live = makeLivePhones({
    host: Effect.succeed({ hostId: "host-1234", hostName: "Studio" }),
    targets: Effect.sync(() => targets),
    send: (t, token, message) => Effect.sync(() => (state.sent.push({ to: t.deviceId, token, message }), state.outcome)),
    threadInfo: (id) => Effect.succeed({ projectId: id === "other" ? "p2" : "p1", projectName: "shop", title: `Title of ${id}`, cardId: id === "card" ? "c1" : undefined, isPrivate: id === "private", startedBy: "owner" }),
    granted: (_a, isOwner, p) => Effect.succeed(isOwner || p === "p1"),
    isWatching: () => state.watching,
    step: () => Effect.sync(() => state.step),
    filesChanged: () => Effect.succeed(6),
    ownerPhones: () => state.ownerPhones,
    now: () => state.now,
  });
  const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);
  const say = async (type: string, threadId: string, more: object = {}) => {
    await run(live.hear({ type, threadId, turnId: `turn-${threadId}`, at: state.now, ...more } as never));
    await run(live.tellAll);
  };
  const last = () => state.sent.at(-1)!;
  return { live, state, run, say, last, targets };
};
const push = { requestId: "r1", toolName: "Bash", input: { command: "git push" } };

test("one starts once a thread has worked a while, then changes, and ends when nothing runs", async () => {
  const { live, state, run, say, last, targets } = setup();
  await say("turn-started", "t1");
  expect(state.sent).toEqual([]);
  state.now += LIVE_AFTER_MS;
  await run(live.beat);
  await run(live.beat);
  expect(state.sent).toHaveLength(1);
  expect(last()).toMatchObject({ token: START, message: { event: "start", glance: { hostName: "Studio", working: 1, needs: 0, threads: [{ id: "t1", state: "working" }] } } });

  // The phone gave its token: changes go there, nothing twice.
  targets[0] = { ...targets[0]!, token: "a".repeat(64) };
  state.step = { done: 6, of: 13, unit: "step" };
  await run(live.beat);
  await run(live.beat);
  expect(state.sent).toHaveLength(2);
  expect(last()).toMatchObject({ token: "a".repeat(64), message: { event: "update", urgent: true, glance: { threads: [{ step: { done: 6, of: 13 } }] } } });
  state.step = { done: 7, of: 13, unit: "step" };
  await run(live.beat);
  expect(last().message.urgent).toBe(false);
  // No news for a while: it still hears from the computer.
  state.now += LIVE_AGAIN_MS;
  await run(live.beat);
  expect(state.sent).toHaveLength(4);

  await say("turn-ended", "t1", { outcome: "completed" });
  expect(last().message).toMatchObject({ event: "end", leaveAt: state.now + LIVE_LEFT_MS, glance: { working: 0, threads: [{ state: "done", line: "Done in 8 min, 6 files changed", files: 6 }] } });
});

test("what needs the owner starts one at once, first in the list, and says what it is", async () => {
  const { say, last } = setup();
  await say("turn-started", "t1");
  await say("turn-started", "t2");
  await say("approval-requested", "t1", push);
  expect(last().message).toMatchObject({ event: "start", glance: { needs: 1, working: 1, threads: [{ id: "t1", state: "needs", ask: { requestId: "r1" } }, { id: "t2" }] } });
});

test("a question offers its answers when they are few and short; a plan is read in the app", async () => {
  const { live, run, say } = setup();
  const see = async () => (await run(live.glanceFor(phone("mine"))))!.threads[0]!;
  const question = (labels: string[]) => ({ requestId: "q", toolName: QUESTION_TOOL, input: { questions: [{ question: "How should people sign in?", options: labels.map((label) => ({ label })) }] } });
  for (const [asked, ask] of [
    [question(["Email link", "Google"]), { requestId: "q", choices: ["Email link", "Google"] }],
    [question(["A", "B", "C"]), undefined],
    [question(["Email link", "A much longer answer than fits"]), undefined],
    [{ requestId: "p", toolName: "ExitPlanMode", input: {} }, undefined],
  ] as const) {
    await say("turn-started", "t1");
    await say("approval-requested", "t1", asked);
    expect((await see()).ask).toEqual(ask);
  }
});

test("each phone sees only what its account may, and only what it asked for", async () => {
  const { live, run, say } = setup();
  for (const id of ["t1", "card", "private", "other"]) await say("turn-started", id);
  const ids = async (p: LiveTarget, prefs?: LivePrefs) => (await run(live.glanceFor(p, prefs)))!.threads.map((t) => t.id).sort();
  expect(await ids(phone("mine"))).toEqual(["card", "other", "private", "t1"]);
  expect(await ids(phone("hers", false))).toEqual(["card", "t1"]);
  expect(await ids(phone("hers", false), LIVE_PREFS_DEFAULT)).toEqual(["t1"]);
  expect(await ids(phone("mine"), { on: true, threads: false, cards: true })).toEqual(["card"]);
  // The phone's widgets keep what they had when something was left out.
  expect((await run(live.glanceFor(phone("mine"), LIVE_PREFS_DEFAULT)))!.part).toBe(true);
  expect(await run(live.glanceFor(phone("mine"), { on: true, threads: true, cards: true }))).not.toHaveProperty("part");
});

test("switched off, or read in the app: none starts, and the one that shows goes", async () => {
  const off = setup([phone("mine", true, { on: false })]);
  await off.say("turn-started", "t1");
  await off.say("approval-requested", "t1", push);
  expect(off.state.sent).toEqual([]);
  off.targets[0] = { ...off.targets[0]!, token: "a".repeat(64) };
  await off.run(off.live.tellAll);
  expect(off.last().message).toMatchObject({ event: "end", leaveAt: off.state.now });

  const reading = setup();
  reading.state.watching = true;
  await reading.say("turn-started", "t1");
  await reading.say("approval-requested", "t1", push);
  expect(reading.state.sent).toEqual([]);

  const quiet = setup();
  quiet.state.ownerPhones = false;
  await quiet.say("turn-started", "t1");
  await quiet.say("approval-requested", "t1", push);
  expect(quiet.state.sent).toEqual([]);
});

test("one the owner swiped away stays away until the next spell of work", async () => {
  const { live, state, run, say, targets } = setup();
  await say("turn-started", "t1");
  await say("approval-requested", "t1", push);
  targets[0] = { ...targets[0]!, token: "a".repeat(64) };
  await run(live.tellAll);
  targets[0] = { ...targets[0]!, token: null };
  await say("approval-resolved", "t1", { requestId: "r1" });
  await say("approval-requested", "t1", { ...push, requestId: "r2" });
  expect(state.sent.map((s) => s.message.event)).toEqual(["start", "update"]);
  await say("turn-ended", "t1", { outcome: "interrupted", interruptReason: "user" });
  await say("turn-started", "t1");
  await say("approval-requested", "t1", push);
  expect(state.sent.map((s) => s.message.event)).toEqual(["start", "update", "start"]);
});

test("what could not be delivered is sent again", async () => {
  const { live, state, run, say } = setup([{ ...phone("mine"), token: "a".repeat(64) }]);
  state.outcome = "failed";
  await say("turn-started", "t1");
  state.outcome = "sent";
  await run(live.beat);
  await run(live.beat);
  expect(state.sent).toHaveLength(2);
});

test("a failed thread may be tried again; one the owner stopped is no news, and old ones go", async () => {
  const { live, state, run, say } = setup();
  await say("turn-started", "t1");
  await say("turn-started", "t2");
  await say("turn-ended", "t1", { outcome: "failed" });
  await say("turn-ended", "t2", { outcome: "interrupted", interruptReason: "user" });
  expect((await run(live.glanceFor(phone("mine"))))!.threads).toEqual([expect.objectContaining({ id: "t1", state: "failed", turnId: "turn-t1" })]);
  expect(live.row("t1")!.ended!.failed).toBe(true);
  state.now += ENDED_SHOWN_MS;
  expect((await run(live.glanceFor(phone("mine"))))!.threads).toEqual([]);
});

test("how far along: its task list, else the threads it handed work to", () => {
  const call = (name: string, input: unknown = {}, done = false) => ({ name, input, done });
  expect(stepOf([])).toBeNull();
  expect(stepOf([call("TodoWrite", { todos: [{ status: "completed" }, { status: "in_progress" }, { status: "pending" }] })])).toEqual({ done: 1, of: 3, unit: "step" });
  expect(stepOf([call("TaskCreate"), call("TaskCreate"), call("TaskUpdate", { taskId: "1", status: "completed" })])).toEqual({ done: 1, of: 2, unit: "step" });
  expect(stepOf([call("Agent", {}, true), call("Agent"), call("Task")])).toEqual({ done: 1, of: 3, unit: "thread" });
  expect(stepOf([call("Agent")])).toBeNull();
});
