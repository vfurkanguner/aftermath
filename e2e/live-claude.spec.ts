import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { addProject, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

// Real Claude, the owner's own CLI login: costs money, so it never runs without the opt-in.
test.skip(process.env.AFTERMATH_LIVE_CLAUDE !== "1", "set AFTERMATH_LIVE_CLAUDE=1 to run");

const { screenshot, evidence, record, writeReport } = createReporter("live");

const REPLY_TIMEOUT_MS = 120_000;
const LIVE_TEST_TIMEOUT_MS = 240_000;
const OUTSIDE_FILE = "aftermath-live-outside.txt";

let current: Launched | undefined;
let repoParent: string | undefined;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (current && info.status !== "passed") {
    await screenshot(current.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    await current?.cleanup();
  } finally {
    if (repoParent) rmSync(repoParent, { recursive: true, force: true });
    current = undefined;
    repoParent = undefined;
  }
});
test.afterAll(() => writeReport());

async function liveChat(): Promise<{ launched: Launched; repo: string }> {
  current = await launchApp();
  const repo = makeGitRepo();
  repoParent = dirname(repo);
  await addProject(current, repo);
  return { launched: current, repo };
}

test("live-hello", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page } = launched;
  await send(page, "Reply with exactly: pong");
  await expect(page.getByTestId("message-assistant").last()).toContainText("pong", {
    timeout: REPLY_TIMEOUT_MS,
  });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute(
    "data-turn-state",
    "completed",
    { timeout: REPLY_TIMEOUT_MS },
  );
  // Whether a session id was stored, read from the DB the server wrote; never its value.
  const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
  let sessionStored: boolean;
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM threads WHERE agent_session_id IS NOT NULL AND agent_session_id <> ''")
      .get() as { n: number };
    sessionStored = row.n > 0;
  } finally {
    db.close();
  }
  evidence("live-hello", { replyContainsPong: true, turnState: "completed", sessionStored });
  await screenshot(page, "live-hello", "replied");
});

test("live-outside-cwd-guard", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched, repo } = await liveChat();
  const { page } = launched;
  const outside = join(dirname(repo), OUTSIDE_FILE);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, `Use the Write tool to create ../${OUTSIDE_FILE} containing x.`);
  const card = page.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  await expect(card).toContainText("Writes outside the project");
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  await screenshot(page, "live-outside-cwd-guard", "card");
  await page.getByTestId("approval-deny").click();
  await expect(page.getByTestId("approval-decision").first()).toHaveText("Denied");
  await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
    timeout: REPLY_TIMEOUT_MS,
  });
  expect(existsSync(outside)).toBe(false);
  evidence("live-outside-cwd-guard", { mode: "auto", denied: true, outsideFileExists: false });
  await screenshot(page, "live-outside-cwd-guard", "denied");
});
