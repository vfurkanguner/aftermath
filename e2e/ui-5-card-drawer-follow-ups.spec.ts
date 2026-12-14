// Card and goal detail follow-ups (2026-12-13): what the drawer says about where a card runs and
// when its runs ran. On the real built app.
//
// How this can fail (written from the code):
// - the Machine row still says "This Mac" after the card's chat moved to another machine;
// - a run row shows only its duration (or an agent name the run never recorded) and hides when it
//   ran, so a Fix from three days ago reads like one from a minute ago;
// - the row's <time> holds "Claude · 18 min" instead of a time.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, drawerTab, rpcCard } from "./helpers/board";
import { createThread } from "./helpers/phase9";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TITLE = "drawer-names-the-machine-a-moved-chat-runs-on-and-when-each-run-ran";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test(TITLE, async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  const moved = await rpcCard(e.page, e.projectId, "moved chat card", { column: "todo" });
  const ran = await rpcCard(e.page, e.projectId, "ran long ago card", { column: "todo" });
  const thread = await createThread(e.page, e.projectId, "moved card chat");
  await closeP13(tr, e);
  withDb(e, (db) => {
    // The card's chat moved to another machine ("Studio"); its history stays here.
    db.prepare("UPDATE cards SET thread_id = ? WHERE id = ?").run(thread.id, moved.id);
    db.prepare("UPDATE threads SET move_state = 'moved', moved_to = ? WHERE id = ?").run(JSON.stringify({ name: "Studio", hostId: null }), thread.id);
    // A Fix that took 18 minutes and ended three days (and two hours) ago.
    const ended = Date.now() - 3 * DAY - 2 * HOUR;
    const iso = (ms: number) => new Date(ms).toISOString();
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot, description_snapshot,
         content_rev, requested_at, started_at, ended_at)
       VALUES (?, ?, 1, 'fix', 'completed', 'in_progress', 'a0', 'ran long ago card', '', 0, ?, ?, ?)`,
    ).run("followups-fix-1", ran.id, iso(ended - 19 * 60_000), iso(ended - 18 * 60_000), iso(ended));
  });
  e = await relaunchP13(tr, e);
  const drawer = e.page.getByTestId("card-drawer");

  // The moved card: the Machine row names the machine its chat moved to, not this Mac.
  await card(e.page, "moved chat card").getByTestId("board-card-handle").click();
  await drawerTab(e.page, "overview");
  const machine = drawer.getByTestId("drawer-meta-machine");
  await expect(machine).toContainText("Studio", { timeout: UI_MS });
  await expect(machine).not.toContainText("This Mac");
  await screenshot(e.page, TITLE, "machine");
  await drawer.getByTestId("drawer-close").click();

  // The card that ran: its Fix row says how long it took and when, and names no agent.
  await card(e.page, "ran long ago card").getByTestId("board-card-handle").click();
  await drawerTab(e.page, "activity");
  const run = drawer.locator('[data-testid="drawer-run"][data-kind="fix"]');
  await expect(run).toHaveCount(1, { timeout: UI_MS });
  await expect(run).toContainText("Fix");
  await expect(run.getByTestId("drawer-run-meta")).toHaveText("18 min · 3 d ago");
  await expect(run.getByTestId("drawer-run-duration")).toContainText("18 min");
  await expect(run.locator("time")).toHaveText("3 d ago");
  await expect(run).not.toContainText("Claude");
  await screenshot(e.page, TITLE, "runs");

  evidence(TITLE, { moved: moved.id, thread: thread.id, ran: ran.id });
});
