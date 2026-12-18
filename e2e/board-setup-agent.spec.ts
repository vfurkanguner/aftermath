// Board setup by an agent (owner decision 2026-12-19: "the agent finds the setup and brings it to
// the user"), on the real built app with the scripted agent (fixtures/agent/board-setup/Inspect.json:
// two reads, then `board_propose_setup`).
// - Set up board on an empty board starts the setup turn: the sheet shows the agent at work with
//   its steps, then its proposal row by row.
// - A row edited in place and Apply write the board's settings; "Last set up" is recorded and the
//   setup chat is a real thread.
//
// How this can fail (written before the code):
// - the turn never starts, or the sheet never leaves "reading the repo";
// - the proposal arrives but a row shows the detection instead of the agent's value;
// - the edit is lost and Apply writes the proposal's value (or nothing);
// - Apply writes nothing that the board's settings read back.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const here = fileURLToPath(new URL(".", import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/board-setup");

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const ok = async <T>(r: Promise<{ ok: boolean; value?: unknown; tag?: string }>): Promise<T> => {
  const out = await r;
  if (!out.ok) throw new Error(`rpc failed: ${out.tag}`);
  return out.value as T;
};

test("board-setup-agent-proposes-the-owner-edits-a-row-and-apply-saves-it", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES });

  await e.page.getByTestId("board-empty-setup").click();
  const sheet = e.page.getByTestId("board-setup-sheet");
  await expect(sheet).toBeVisible({ timeout: UI_MS });

  // The agent at work, its steps as they come.
  const working = sheet.getByTestId("board-setup-working");
  await expect(working).toBeVisible({ timeout: UI_MS });
  await expect(working.getByTestId("board-setup-step").first()).toContainText("README.md", { timeout: 30_000 });
  await screenshot(e.page, "board-setup-agent", "working");

  // Its proposal, row by row: the agent's values and reasons.
  const proposal = sheet.getByTestId("board-setup-proposal");
  await expect(proposal).toBeVisible({ timeout: 60_000 });
  await expect(sheet).toHaveAttribute("data-phase", "proposal");
  await expect(proposal.getByTestId("board-setup-row-worktreeSetup")).toContainText("echo ready");
  await expect(proposal.getByTestId("board-setup-row-worktreeSetup")).toContainText("Nothing to install");
  await expect(proposal.getByTestId("board-setup-row-mergeChecks")).toContainText("Status");
  await expect(proposal.getByTestId("board-setup-row-packageManager")).toContainText("npm");
  await expect(proposal.getByTestId("board-setup-question")).toContainText("lint");
  await screenshot(e.page, "board-setup-agent", "proposal");

  // An edit in place.
  await proposal.getByTestId("board-setup-change-worktreeSetup").click();
  const input = proposal.getByTestId("board-setup-worktree-input");
  await input.fill("echo edited");
  await proposal.getByTestId("board-setup-change-worktreeSetup").click();
  await expect(proposal.getByTestId("board-setup-row-worktreeSetup")).toContainText("echo edited");
  await screenshot(e.page, "board-setup-agent", "edited");

  await sheet.getByTestId("board-setup-create").click();
  await expect(sheet).toBeHidden({ timeout: UI_MS });

  // Saved: the edited setup, the agent's merge check; "Last set up" and the proposal are kept.
  const tests = await ok<{ worktreeSetup: string }>(rawRpc(e.page, "GetTestSettings", { projectId: e.projectId }));
  expect(tests.worktreeSetup).toBe("echo edited");
  const merge = await ok<{ checks: string[]; auto: boolean }>(rawRpc(e.page, "GetMergeSettings", { projectId: e.projectId }));
  expect(merge.checks).toEqual(["git status --short"]);
  expect(merge.auto).toBe(false);
  const state = await ok<{ run: { state: string; threadId: string } | null; lastSetUpAt: string | null }>(
    rawRpc(e.page, "GetBoardSetupAgent", { projectId: e.projectId }),
  );
  expect(state.lastSetUpAt).not.toBeNull();
  expect(state.run?.state).toBe("proposed");
  // The setup chat is a real thread of the project.
  const threads = (await workspace(e.page)).projects[0]!.threads.map((t) => t.id);
  expect(threads).toContain(state.run!.threadId);
  evidence("board-setup-agent-proposes-the-owner-edits-a-row-and-apply-saves-it", { tests, merge, state });
});
