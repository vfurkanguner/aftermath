// The further agents (OpenCode, GitHub Copilot, Cursor, Grok, Kiro, Pi), on the real built app with
// the scripted agent standing in for their CLIs (the ACP client and each agent's own switches are
// unit-tested in packages/agent-acp and packages/agent-cli).
//
// How this can fail (written before the run):
// - a Mac without their CLIs shows them: in the composer's picker, or as rows in Settings;
// - Add account does not offer them, or shows all ten in one long list;
// - one that is not installed offers a sign-in that cannot work, instead of its install or its page;
// - after its install it stays hidden until a restart, or shows without its own logo;
// - a thread on it is refused, runs on another agent, or skips the approval gate.
import { expect, test } from "@playwright/test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawRpc } from "./helpers/observe";
import { openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE } from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const FIRST_AGENTS = ["claude", "codex", "antigravity", "muse"];
const MORE = ["opencode", "copilot", "cursor", "grok", "kiro", "pi"];
const bins: string[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
  for (const dir of bins.splice(0)) rmSync(dir, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

test("more-agents-appear-once-their-cli-is-here", async () => {
  test.setTimeout(TURN_MS * 4);
  const t = "more-agents-appear-once-their-cli-is-here";
  const bin = mkdtempSync(join(tmpdir(), "aftermath-e2e-bin-"));
  bins.push(bin);
  const e = await setupP13(tr, e2eLaunchEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }));
  await setBoardSettings(e.page, { autoPipeline: false });
  await setWindowSize(e, WINDOW_WIDE);
  const agents = async () => (await rpcValue<{ id: string }[]>(e.page, "GetAgents", {})).map((a) => a.id);
  expect(await agents()).toEqual(FIRST_AGENTS);

  // Settings: no rows of theirs; Add account keeps them behind one quiet button.
  const settings = await openSettings(e.page, "accounts");
  await expect(settings.getByTestId("account-row-muse-default")).toBeVisible({ timeout: UI_MS });
  for (const id of MORE) await expect(settings.getByTestId(`account-row-${id}-default`)).toHaveCount(0);
  await settings.getByTestId("account-add").click();
  const dialog = e.page.getByTestId("account-sign-in-dialog");
  await expect(dialog.getByTestId("account-provider-grok")).toHaveCount(0);
  await screenshot(e.page, t, "add-first");
  await dialog.getByTestId("account-more-agents").click();
  for (const id of MORE) await expect(dialog.getByTestId(`account-provider-${id}`).locator(`svg[data-brand-logo="${id}"]`)).toBeVisible();
  await expect(dialog.getByRole("radio")).toHaveCount(MORE.length);
  await screenshot(e.page, t, "add-more");

  // Not here yet: Grok is installed from here, Cursor from its own page.
  await dialog.getByTestId("account-provider-grok").click();
  await dialog.getByTestId("account-add-next").click();
  await expect(dialog.getByTestId("account-agent-missing")).toHaveText("Grok is not on this Mac yet. Install it, then sign in.");
  await expect(dialog.getByTestId("account-add-start")).toHaveText("Install");
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await screenshot(e.page, t, "not-installed");
  await dialog.getByTestId("account-add-back").click();
  await dialog.getByTestId("account-provider-cursor").click();
  await dialog.getByTestId("account-add-next").click();
  await expect(dialog.getByTestId("account-add-get")).toHaveAttribute("href", "https://cursor.com/cli");
  // Back to the further agents, then to the first ones.
  await dialog.getByTestId("account-add-back").click();
  await dialog.getByTestId("account-add-back").click();
  await expect(dialog.getByTestId("account-provider-claude")).toBeVisible();
  await dialog.getByTestId("account-add-cancel").click();

  // Its CLI arrives; what the install terminal does as it ends shows it without a restart.
  writeFileSync(join(bin, "grok"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "grok"), 0o755);
  await rawRpc(e.page, "CheckAccountLogin", { accountId: "grok-default" });
  const row = settings.getByTestId("account-row-grok-default");
  await expect(row.locator('svg[data-brand-logo="grok"]')).toBeVisible({ timeout: UI_MS });
  await expect(row.getByTestId("account-install-grok-default")).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, t, "installed");
  expect(await agents()).toEqual([...FIRST_AGENTS, "grok"]);
  await e.page.getByTestId("settings-close").click();

  // The composer's picker has it, and a thread runs on it.
  await e.page.getByTestId("new-chat").first().click();
  const draft = e.page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await draft.getByTestId("composer-controls").getByTestId("agent-picker").click();
  await expect(e.page.locator('[data-testid="agent-option"]')).toHaveCount(5, { timeout: UI_MS });
  await expect(e.page.locator('[data-testid="agent-option"][data-agent="grok"]')).toHaveText("Grok");
  await screenshot(e.page, t, "picker");
  await e.page.keyboard.press("Escape");

  const thread = await rpcValue<{ id: string; accountId: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "grok",
    model: "default",
    permissionMode: "auto",
    title: "grok thread",
  });
  expect(thread.accountId).toBe("grok-default");
  const turn = await sendRpc(e.page, thread.id, "echo hello grok");
  expect((await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS)).type).toBe("turn-completed");
  expect(storedEvents(e.dataDir, thread.id).find((ev) => ev.type === "turn-started")?.body.agent).toBe("grok");
  evidence(t, { threadId: thread.id, account: thread.accountId });
});
