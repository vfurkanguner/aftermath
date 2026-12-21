// AFT-607: the owner's own chat opens a card on another of their projects' boards. Seen on broworks:
// the owner asked for a card on the Rovenue board, the board tools reached only the current
// project, and a spec file was written into the Rovenue repo instead; the card was never opened.
//
// How this can fail (written before the test):
// - `board_create_card { project }` from the owner's chat is refused, or makes the card on the
//   current board, or anywhere but the other board's Backlog;
// - a card's own run (not the owner) reaches another board too;
// - a refused call still leaves a card on the other board.
//
// Each test runs the built app on a fresh data dir with two projects: the board repo and a second
// repo in a folder named `rovenue` (a project's name is its folder's). No paid model: the scripted
// agent's fixtures (e2e/fixtures/agent/aft-607) are picked by the prompt's first word (a card run's
// by its title's).
import { renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { rawRpc } from "./helpers/observe";
import { cardDetail, column, makeBoardRepo, readyBoard, rpcCard, rpcMove } from "./helpers/board";
import { addProjectRpc, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const RUN_MS = 90_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-607") };
const BOARD_SERVER = "aftermath-board";
/** `OTHER_PROJECT_OWNER_ONLY` (packages/server/src/kanban/agent-tools.ts). */
const OWNER_ONLY = "Only the owner's own chat can open a card on another project's board.";
/** AFT-614 `otherProjectToolsOff` (packages/server/src/kanban/agent-tools.ts). */
const OTHER_BOARD_TOOLS_OFF = (name: string) =>
  `The owner turned off Let agents manage cards on ${name}: no card can be made there. Nothing was changed.`;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A second committed repo in a folder named `rovenue`, added as a project; returns its id. */
const addRovenue = async (e: P13Env): Promise<string> => {
  const made = makeBoardRepo();
  const repo = join(dirname(made), "rovenue");
  renameSync(made, repo);
  tr.dirs.push(dirname(repo));
  return addProjectRpc(e.page, repo);
};

/** A project's cards as stored. */
const cardsOf = (e: P13Env, projectId: string): { title: string; column: string; priority: string | null }[] => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare(`SELECT title, column_id AS "column", priority FROM cards WHERE project_id = ?`)
      .all(projectId) as { title: string; column: string; priority: string | null }[];
  } finally {
    db.close();
  }
};

/** The thread's `board_create_card` results, oldest first. */
const createResults = (e: P13Env, threadId: string): { output: string; isError: boolean }[] => {
  const events = storedEvents(e.dataDir, threadId);
  const results = new Map(events.filter((ev) => ev.type === "tool-result").map((ev) => [String(ev.body.toolCallId), ev.body] as const));
  return events
    .filter((ev) => ev.type === "tool-call" && String(ev.body.name) === `mcp__${BOARD_SERVER}__board_create_card`)
    .map((ev) => {
      const r = results.get(String(ev.body.toolCallId));
      return { output: String(r?.output ?? ""), isError: r?.isError === true };
    });
};

/** Rovenue's board, opened from the sidebar's board switch (as the owner would). */
const openBoardOf = async (page: Page, projectId: string): Promise<Locator> => {
  const board = readyBoard(page, projectId);
  await page.getByTestId("sidebar-board-switch").first().dispatchEvent("click");
  await page.locator(`[data-testid="sidebar-board-option"][data-project-id="${projectId}"]`).first().dispatchEvent("click");
  await expect(board).toBeVisible({ timeout: UI_MS });
  return board;
};

test("aft-607-owner-chat-opens-a-card-in-another-projects-backlog", async () => {
  test.setTimeout(TURN_MS * 6);
  const e = await setupP13(tr, ENV);
  const rovenueId = await addRovenue(e);
  const chat = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "broworks planning",
  });
  await openThreadById(e.page, chat.id);
  const turn = await sendRpc(e.page, chat.id, "crossboard please");
  expect((await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS)).type).toBe("turn-completed");

  // The call succeeded and names the board it landed on…
  const [result] = createResults(e, chat.id);
  expect(result?.isError).toBe(false);
  expect(JSON.parse(result!.output)).toMatchObject({ project: { id: rovenueId, name: "rovenue" }, card: { title: "Rovenue web billing", column: "backlog" } });
  // …the card is on Rovenue's board, in Backlog, and not on this one.
  expect(cardsOf(e, rovenueId)).toEqual([{ title: "Rovenue web billing", column: "backlog", priority: "high" }]);
  expect(cardsOf(e, e.projectId).map((c) => c.title)).not.toContain("Rovenue web billing");

  // The owner sees it on Rovenue's board, in its Backlog column.
  await openBoardOf(e.page, rovenueId);
  await expect(column(e.page, "backlog").locator('[data-testid="card-title"]').getByText("Rovenue web billing", { exact: true })).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "aft-607-owner-chat-opens-a-card-in-another-projects-backlog", "rovenue-backlog");
});

// AFT-614 (review of AFT-607): the other board's own "Let agents manage cards" holds there too.
// How it could fail: only the chat's board's setting is read, so a card still appears on Rovenue.
test("aft-614-other-board-with-agent-cards-off-refuses-the-card", async () => {
  test.setTimeout(TURN_MS * 6);
  const e = await setupP13(tr, ENV);
  const rovenueId = await addRovenue(e);
  const off = await rawRpc(e.page, "SetBoardSettings", { projectId: rovenueId, agentsManageCards: false });
  expect(off.ok).toBe(true);
  const chat = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "broworks planning",
  });
  await openThreadById(e.page, chat.id);
  const turn = await sendRpc(e.page, chat.id, "crossboard please");
  expect((await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS)).type).toBe("turn-completed");

  // The call is refused naming that board's setting…
  const [result] = createResults(e, chat.id);
  expect(result?.isError).toBe(true);
  expect(result?.output).toContain(OTHER_BOARD_TOOLS_OFF("rovenue"));
  // …and Rovenue's board stays empty.
  expect(cardsOf(e, rovenueId)).toEqual([]);
  await openBoardOf(e.page, rovenueId);
  await expect(column(e.page, "backlog").locator('[data-testid="card-title"]').getByText("Rovenue web billing", { exact: true })).toHaveCount(0);
  await screenshot(e.page, "aft-614-other-board-with-agent-cards-off-refuses-the-card", "rovenue-empty");
});

test("aft-607-a-card-run-cannot-reach-another-projects-board", async () => {
  test.setTimeout(RUN_MS * 3);
  const e = await setupP13(tr, ENV);
  const rovenueId = await addRovenue(e);
  // A card of this board whose own run asks for a card on Rovenue.
  const made = await rpcCard(e.page, e.projectId, "crosscard tries the other board", { column: "backlog" });
  await rpcMove(e.page, made.id, "in_progress");
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await cardDetail(e.page, made.id)).card.threadId;
        return threadId !== null;
      },
      { timeout: RUN_MS },
    )
    .toBe(true);

  // The run's call is refused as the owner's only…
  await expect.poll(() => createResults(e, threadId!).length, { timeout: RUN_MS }).toBe(1);
  const [result] = createResults(e, threadId!);
  expect(result?.isError).toBe(true);
  expect(result?.output).toContain(OWNER_ONLY);
  // …and nothing was made on Rovenue's board.
  expect(cardsOf(e, rovenueId)).toEqual([]);
  await openBoardOf(e.page, rovenueId);
  await expect(column(e.page, "backlog").locator('[data-testid="card-title"]').getByText("Sneaked onto Rovenue", { exact: true })).toHaveCount(0);
  await screenshot(e.page, "aft-607-a-card-run-cannot-reach-another-projects-board", "rovenue-empty");
});
