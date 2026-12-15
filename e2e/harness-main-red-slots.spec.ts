// Harness 2026-12-15 (card "while main is red, the main is red card gets the next e2e slot first;
// other Test runs wait"). On the night of 2026-12-14/15 the "main is red" card's fix waited hours
// for a test slot while every slot ran other cards' Test runs, which could not merge anyway.
//
// Here, with one test slot held by a test run that never ends (`hang holder`): another card's Test
// run asks first, the "main is red" card's second. When the slot frees, the red card's run takes it
// (its activity says it jumped the queue), and the other card's run stays held while main is red,
// even with the slot free again. Once the red card is Done (main green), the held run starts.
//
// How it could fail (written before the code): the slot goes first come first served, so the
// other card's run starts first; or the other card's run starts as soon as a slot is free while
// main is still red; or it stays held after the red card is Done (nothing promotes the queue).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { card, cardDetail, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13E2e, sleep, START_UNDO_MS, UI_MS } from "./helpers/phase13";
import { pipelineDetail } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TEST_MS = 120_000;
const POLL = { intervals: [250] };
/** Past the undo window: the server's window closes and the run is queued. */
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
/** After a slot frees, a promotion would have claimed a waiting test within this. */
const SLOT_FREED_MS = 1_500;

/** The server's own copy (packages/server/src/kanban/main-red.ts, test-slots.ts). */
const MAIN_RED_CARDS_OPENED_LINE = "Opened by the board: the same tests fail on main and on cards' test runs";
const MAIN_RED_JUMP_LINE = "Main is red: this card's e2e run went to the front of the test-slot queue";

/**
 * Makes `cardId` the project's open "main is red" card, as the board opens one from cards' test
 * runs (`mainRedFromCardsWrite`): made by the board (a label, no scheduled run) with its opening line.
 */
const markMainRed = (e: P13Env, cardId: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE cards SET created_by_label = 'Board', created_by_task_run = NULL WHERE id = ?").run(cardId);
    db.prepare("INSERT INTO card_activity (id, card_id, at, text, actor) VALUES (?, ?, ?, ?, NULL)").run(
      randomUUID(),
      cardId,
      new Date().toISOString(),
      MAIN_RED_CARDS_OPENED_LINE,
    );
  } finally {
    db.close();
  }
};

/** The card's newest test run's state (`queued`, `running`, …), or null. */
const testState = async (e: P13Env, cardId: string): Promise<string | null> =>
  (await cardDetail(e.page, cardId)).runs.find((r) => r.kind === "test")?.state ?? null;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("main-red-card-takes-the-next-slot-others-wait-until-green", async () => {
  test.setTimeout(TEST_MS * 2);
  const t = "main-red-card-takes-the-next-slot-others-wait-until-green";
  const e = await setupP13E2e(tr);
  // One test slot: every other test run waits behind the holder's.
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 1 })).ok).toBe(true);
  const holder = await rpcCard(e.page, e.projectId, "hang holder");
  const other = await rpcCard(e.page, e.projectId, "echo other");
  // The red card's own test-writing turn never ends either (`hang`): its run keeps the card open
  // (it can never pass and close itself), so only the owner's Done below turns main green.
  const red = await rpcCard(e.page, e.projectId, "hang main is red: phase-14-git-panel");

  // The holder's test-writing turn never ends: it holds the one slot. It starts while main is
  // still green (a Test run already running is never stopped by the hold).
  await rpcMove(e.page, holder.id, "test", 0);
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  // Main turns red: the red card is the project's open "main is red" card from now on.
  markMainRed(e, red.id);

  // The other card asks first, the red card second: both wait.
  await rpcMove(e.page, other.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await rpcMove(e.page, red.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  expect(await testState(e, other.id)).toBe("queued");
  expect(await testState(e, red.id)).toBe("queued");
  await expect(card(e.page, "echo other")).toHaveAttribute("data-badge", "queued");
  await screenshot(e.page, t, "both-waiting");

  // The slot frees: the red card's run takes it, though it asked second; the other keeps waiting.
  await rpcMove(e.page, holder.id, "backlog", 0, true);
  await expect.poll(() => testState(e, red.id), { timeout: UI_MS, ...POLL }).not.toBe("queued");
  expect(await testState(e, other.id)).toBe("queued");
  // The only other waiting run is held for the red main (it could not have taken the slot), so the
  // red card passed nobody: no "jumped the queue" line (the engine test covers the line itself).
  expect((await pipelineDetail(e, red.id)).activity.map((a) => a.text)).not.toContain(MAIN_RED_JUMP_LINE);

  await expect(card(e.page, "hang main is red: phase-14-git-panel")).toHaveAttribute("data-badge", "running", { timeout: UI_MS });

  // Others wait: while main is red, the other card's run never starts, even with a test slot free
  // (a second slot opens beside the red card's run).
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 2 })).ok).toBe(true);
  await sleep(SLOT_FREED_MS);
  expect(await testState(e, other.id)).toBe("queued");
  await expect(card(e.page, "echo other")).toHaveAttribute("data-badge", "queued");
  await screenshot(e.page, t, "other-held-while-main-is-red");

  // Main green: the red card is Done (its fix merged), and the held run starts in its usual order.
  await rpcMove(e.page, red.id, "done", 0, true);
  await expect.poll(() => testState(e, other.id), { timeout: UI_MS, ...POLL }).not.toBe("queued");
  await screenshot(e.page, t, "other-started-once-green");
  evidence(t, { red: red.id, other: other.id, holder: holder.id });
});
