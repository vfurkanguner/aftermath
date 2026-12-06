// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
// C1 dispatcher, Task 4: the engine starts Todo cards by itself when "Auto-pull from Todo" is on.
//
// How this can fail (written before the code):
// - nothing starts when the switch turns on, or cards start while it is off;
// - a started card gets an undo window (it must start at once), or lands at the top of In progress
//   and jumps work already there;
// - a card starts before its dependency is Done with its commits merged into the root's HEAD, or
//   never starts once they are;
// - a Todo card that waits says nothing about why (`todoWaiting`);
// - two triggers firing together start the same card twice, or more cards than `maxRunning`.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; the agent is the
// scripted one (`hang`: a turn that never ends and holds its slot; `fail`: a turn that fails at
// once; `echo`: a turn that completes). Everything is driven by RPC; evidence holds ids and states.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, git, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, sleep, START_UNDO_MS } from "./helpers/phase13";
import { pipelineDetail, setBoardSettings } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** A dispatch (refresh, pick, start) lands well within this, the scripted turn's start included. */
const DISPATCH_MS = 30_000;
const DISPATCHER_LINE = "Started by the dispatcher";

type Waiting = { kind: string; on?: { id: string; title: string }[]; resetsAt?: string } | null;
type DispatchCard = {
  id: string;
  title: string;
  column: string;
  rank: string;
  undoRunId: string | null;
  undoRemainingMs: number | null;
  todoWaiting: Waiting;
};

const cardOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  (await pipelineDetail(e, id)).card as unknown as DispatchCard;
const depsOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  ((await pipelineDetail(e, id)).card as unknown as { dependsOn: string[] }).dependsOn;
const runsOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  (await pipelineDetail(e, id)).runs.map((r) => `${r.kind}:${r.state}`);
const activityOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  (await pipelineDetail(e, id)).activity.map((a) => a.text);
const inProgressOrder = async (e: { page: Parameters<typeof boardSnapshot>[0]; projectId: string }) =>
  ((await boardSnapshot(e.page, e.projectId)).cards as unknown as DispatchCard[])
    .filter((c) => c.column === "in_progress")
    .map((c) => c.title);

async function setAutoPull(page: Parameters<typeof rawRpc>[0], projectId: string, autoPull: boolean): Promise<void> {
  const exit = await rawRpc(page, "SetBoardAutoPull", { projectId, autoPull });
  if (!exit.ok) throw new Error(`SetBoardAutoPull failed: ${exit.tag}`);
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("dispatcher-starts-in-dependency-order", async () => {
  test.setTimeout(DISPATCH_MS * 6);
  const e = await setupP13(tr);
  await setBoardSettings(e.page, { maxRunning: 1 });

  // A card already in In progress (its run failed: it holds no slot). A dispatched card goes below it.
  const x = await rpcCard(e.page, e.projectId, "fail X");
  await rpcMove(e.page, x.id, "in_progress", 0);
  await expect
    .poll(async () => (await runsOf(e, x.id))[0], { timeout: DISPATCH_MS, ...POLL })
    .toBe("first:failed");

  // B depends on A. Auto-pull is off (the default): nothing moves, and every Todo card says so.
  const a = await rpcCard(e.page, e.projectId, "hang A");
  const created = await rawRpc(e.page, "CreateCard", { projectId: e.projectId, column: "todo", title: "echo B", dependsOn: [a.id] });
  if (!created.ok) throw new Error(`CreateCard failed: ${created.tag}`);
  const b = created.value as { id: string };
  const off = await rawRpc(e.page, "GetBoardAutoPull", { projectId: e.projectId });
  expect(off.ok ? off.value : null).toEqual({ projectId: e.projectId, autoPull: false });
  await sleep(START_UNDO_MS);
  expect((await cardOf(e, a.id)).column).toBe("todo");
  expect((await cardOf(e, a.id)).todoWaiting).toEqual({ kind: "auto-pull-off" });
  expect((await cardOf(e, b.id)).todoWaiting).toEqual({ kind: "auto-pull-off" });
  expect(await runsOf(e, a.id)).toEqual([]);

  // On: A starts at once (no undo window), at the bottom of In progress; B waits on A.
  await setAutoPull(e.page, e.projectId, true);
  await expect.poll(async () => (await cardOf(e, a.id)).column, { timeout: DISPATCH_MS, ...POLL }).toBe("in_progress");
  const started = await cardOf(e, a.id);
  expect(started.undoRunId).toBeNull();
  expect(started.undoRemainingMs).toBeNull();
  expect(await inProgressOrder(e)).toEqual(["fail X", "hang A"]);
  await expect.poll(async () => (await runsOf(e, a.id))[0], { timeout: DISPATCH_MS, ...POLL }).toBe("first:running");
  expect(await activityOf(e, a.id)).toContain(DISPATCHER_LINE);
  await expect
    .poll(async () => (await cardOf(e, b.id)).todoWaiting, { timeout: DISPATCH_MS, ...POLL })
    .toEqual({ kind: "dependency", on: [{ id: a.id, title: "hang A", done: false }] });
  expect((await cardOf(e, b.id)).column).toBe("todo");

  // A commits, and its branch is merged into the root's HEAD (where B's worktree will branch from).
  const worktree = (await pipelineDetail(e, a.id)).worktree;
  if (worktree === null) throw new Error("A has no worktree");
  writeFileSync(join(worktree.path, "feature-a.txt"), "a\n");
  git(worktree.path, "add", "feature-a.txt");
  git(worktree.path, "commit", "-q", "-m", "feature a");
  git(e.repo, "merge", "-q", "--no-ff", "--no-edit", worktree.branch);

  // A to Done (its slot frees): B starts, and its worktree has A's code.
  await rpcMove(e.page, a.id, "done", 0, true);
  await expect.poll(async () => (await runsOf(e, b.id))[0] ?? null, { timeout: DISPATCH_MS, ...POLL }).toMatch(/^first:/);
  expect((await cardOf(e, b.id)).todoWaiting).toBeNull();
  expect(await activityOf(e, b.id)).toContain(DISPATCHER_LINE);
  // B's run is recorded before its worktree is made (`first:starting`): wait for the worktree.
  await expect
    .poll(async () => (await pipelineDetail(e, b.id)).worktree, { timeout: DISPATCH_MS, ...POLL })
    .not.toBeNull();
  const bTree = (await pipelineDetail(e, b.id)).worktree;
  git(e.repo, "merge-base", "--is-ancestor", worktree.branch, bTree!.branch);

  await screenshot(e.page, "dispatcher-starts-in-dependency-order", "board");
  evidence("dispatcher-starts-in-dependency-order", {
    a: a.id,
    b: b.id,
    aUndoRunId: started.undoRunId,
    inProgressOrder: ["fail X", "hang A"],
    bWaitedOn: [a.id],
    bStartedAfterMerge: true,
  });
});

// D4 follow-ups: the owner's `UpdateCard` writes the dependency list with the edit in one
// transaction, and the same list again (order aside) is not written at all.
// How it could fail: a reordered-but-equal list is rewritten (the stored order changes); a refused
// list still lands the title; a title + cleared list lands only half, or never wakes the dispatcher.
test("dispatcher-owner-dependency-update", async () => {
  test.setTimeout(DISPATCH_MS * 4);
  const e = await setupP13(tr);
  await setBoardSettings(e.page, { maxRunning: 1 });
  // A and X never leave Backlog: B waits on both until its list is cleared.
  const a = await rpcCard(e.page, e.projectId, "hang A", { column: "backlog" });
  const x = await rpcCard(e.page, e.projectId, "hang X", { column: "backlog" });
  const created = await rawRpc(e.page, "CreateCard", {
    projectId: e.projectId,
    column: "todo",
    title: "echo B",
    dependsOn: [a.id, x.id],
  });
  if (!created.ok) throw new Error(`CreateCard failed: ${created.tag}`);
  const b = created.value as { id: string };
  await setAutoPull(e.page, e.projectId, true);
  await expect
    .poll(async () => (await cardOf(e, b.id)).todoWaiting, { timeout: DISPATCH_MS, ...POLL })
    .toEqual({ kind: "dependency", on: [{ id: a.id, title: "hang A", done: false }, { id: x.id, title: "hang X", done: false }] });

  // The same ids in another order: nothing is written, so the stored order stays as created.
  const same = await rawRpc(e.page, "UpdateCard", { cardId: b.id, dependsOn: [x.id, a.id] });
  expect(same.ok).toBe(true);
  expect(await depsOf(e, b.id)).toEqual([a.id, x.id]);

  // A refused list (the card itself) changes nothing, the title included.
  const refused = await rawRpc(e.page, "UpdateCard", { cardId: b.id, title: "echo B2", dependsOn: [b.id] });
  expect(refused.ok).toBe(false);
  expect(refused.ok ? null : refused.tag).toBe("DependencyInvalid");
  const kept = await cardOf(e, b.id);
  expect(kept.title).toBe("echo B");
  expect(await depsOf(e, b.id)).toEqual([a.id, x.id]);
  expect(await runsOf(e, b.id)).toEqual([]);

  // A new title and a cleared list land together, and the dispatcher starts B at once.
  const cleared = await rawRpc(e.page, "UpdateCard", { cardId: b.id, title: "echo B3", dependsOn: [] });
  expect(cleared.ok).toBe(true);
  expect((await cardOf(e, b.id)).title).toBe("echo B3");
  expect(await depsOf(e, b.id)).toEqual([]);
  await expect.poll(async () => (await runsOf(e, b.id))[0] ?? null, { timeout: DISPATCH_MS, ...POLL }).toMatch(/^first:/);
  expect(await activityOf(e, b.id)).toContain(DISPATCHER_LINE);
  expect((await cardOf(e, a.id)).column).toBe("backlog");
  expect((await cardOf(e, x.id)).column).toBe("backlog");

  await screenshot(e.page, "dispatcher-owner-dependency-update", "board");
  evidence("dispatcher-owner-dependency-update", {
    b: b.id,
    reorderedKeptOrder: [a.id, x.id],
    refusedTag: "DependencyInvalid",
    clearedStarted: true,
  });
});

test("dispatcher-rapid-triggers-start-once", async () => {
  test.setTimeout(DISPATCH_MS * 4);
  const e = await setupP13(tr);
  // Two slots and three ready cards: one pass makes several picks, each re-checked under the lock.
  await setBoardSettings(e.page, { maxRunning: 2 });
  const c = await rpcCard(e.page, e.projectId, "hang C");
  const b = await rpcCard(e.page, e.projectId, "hang B");
  const a = await rpcCard(e.page, e.projectId, "hang A"); // the top of Todo: picked first, then B

  // Many triggers at once: the switch (three times), a dependency edit, and a card entering Todo.
  const extra = await rpcCard(e.page, e.projectId, "hang Z", { column: "backlog" });
  await Promise.all([
    setAutoPull(e.page, e.projectId, true),
    setAutoPull(e.page, e.projectId, true),
    rawRpc(e.page, "UpdateCard", { cardId: c.id, dependsOn: [] }),
    rpcMove(e.page, extra.id, "todo", 5),
    setAutoPull(e.page, e.projectId, true),
  ]);
  for (const id of [a.id, b.id]) {
    await expect.poll(async () => (await runsOf(e, id))[0] ?? null, { timeout: DISPATCH_MS, ...POLL }).toBe("first:running");
  }
  // Several dispatch passes later, still exactly one run each, and never more than `maxRunning`.
  await sleep(START_UNDO_MS);
  expect(await runsOf(e, a.id)).toEqual(["first:running"]);
  expect(await runsOf(e, b.id)).toEqual(["first:running"]);
  expect(await runsOf(e, c.id)).toEqual([]);
  expect(await runsOf(e, extra.id)).toEqual([]);
  const board = await boardSnapshot(e.page, e.projectId);
  expect(board.runningAll).toBe(2);
  expect(board.cards.filter((x) => x.column === "in_progress").map((x) => x.title)).toEqual(["hang A", "hang B"]);
  // Ready but no slot: no waiting reason.
  expect((await cardOf(e, c.id)).todoWaiting).toBeNull();

  // Off: a slot frees and nothing moves.
  await setAutoPull(e.page, e.projectId, false);
  await rpcMove(e.page, a.id, "done", 0, true);
  await sleep(START_UNDO_MS);
  expect((await cardOf(e, c.id)).column).toBe("todo");
  expect((await cardOf(e, c.id)).todoWaiting).toEqual({ kind: "auto-pull-off" });
  expect(await runsOf(e, c.id)).toEqual([]);
  expect((await boardSnapshot(e.page, e.projectId)).runningAll).toBe(1);

  evidence("dispatcher-rapid-triggers-start-once", { a: a.id, b: b.id, runsEach: 1, runningAll: 2, offStartsNothing: true });
});
