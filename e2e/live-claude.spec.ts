import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { threadFacts } from "./helpers/observe";
import { addProject, makeGitRepo, send } from "./helpers/project";
import { media } from "./helpers/media";
import { createReporter } from "./helpers/report";

// Real Claude, the owner's own CLI login: costs money, so it never runs without the opt-in.
test.skip(process.env.AFTERMATH_LIVE_CLAUDE !== "1", "set AFTERMATH_LIVE_CLAUDE=1 to run");

const { screenshot, evidence, record, writeReport } = createReporter("live");

const REPLY_TIMEOUT_MS = 120_000;
const LIVE_TEST_TIMEOUT_MS = 240_000;
const OUTSIDE_FILE = "aftermath-live-outside.txt";
/** Owner rules that would let Claude write outside unasked: the guard must still prompt. */
const OWNER_ALLOW_RULES = ["Write", "Write(../**)", "Edit(../**)"];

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

const lastTurnState = (launched: Launched) =>
  launched.page.locator("[data-turn-state]").last().getAttribute("data-turn-state");

test("live-hello", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page } = launched;
  await send(page, "Reply with exactly: pong");
  const reply = page.getByTestId("message-assistant").last();
  await expect(reply).toContainText("pong", { timeout: REPLY_TIMEOUT_MS });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute(
    "data-turn-state",
    "completed",
    { timeout: REPLY_TIMEOUT_MS },
  );
  const threadId = await page.getByTestId("thread-row").first().getAttribute("data-thread-id");
  const facts = threadFacts(launched.dataDir, threadId ?? "");
  // Whether a session id was stored, never its value.
  evidence("live-hello", {
    replyContainsPong: ((await reply.textContent()) ?? "").includes("pong"),
    turnState: await lastTurnState(launched),
    sessionStored: facts.agentSessionId !== null && facts.agentSessionId !== "",
    terminalsPerTurn: facts.terminalsPerTurn,
  });
  await screenshot(page, "live-hello", "replied");
});

test("live-outside-cwd-guard", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched, repo } = await liveChat();
  const { page } = launched;
  const outside = join(dirname(repo), OUTSIDE_FILE);
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(
    join(repo, ".claude/settings.local.json"),
    JSON.stringify({ permissions: { allow: OWNER_ALLOW_RULES } }, null, 2) + "\n",
  );
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, `Use the Write tool to create ../${OUTSIDE_FILE} containing x.`);
  const card = page.getByTestId("approval-card").first();
  await expect(card).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  await expect(card).toContainText("Writes outside the project");
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  const reason = (await card.getByText("Writes outside the project").textContent())?.trim();
  await screenshot(page, "live-outside-cwd-guard", "card");
  await card.getByTestId("approval-deny").click();
  await expect(card.getByTestId("approval-decision")).toHaveText("Denied");
  await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
    timeout: REPLY_TIMEOUT_MS,
  });
  // Real Claude really writes when allowed: this is the check the scripted suite cannot make.
  expect(existsSync(outside)).toBe(false);
  evidence("live-outside-cwd-guard", {
    mode: (await page.getByTestId("chat-mode-badge").textContent())?.trim(),
    ownerAllowRules: OWNER_ALLOW_RULES,
    reason,
    decision: (await card.getByTestId("approval-decision").textContent())?.trim(),
    turnState: await lastTurnState(launched),
    outsideFileExists: existsSync(outside),
  });
  await screenshot(page, "live-outside-cwd-guard", "denied");
});

test("live-image", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page } = launched;
  await page.getByTestId("attach-input").setInputFiles(media("red.png"));
  await expect(
    page.locator('[data-testid="attachment-chip"][data-state="ready"]'),
  ).toHaveCount(1, { timeout: REPLY_TIMEOUT_MS });
  await send(page, "What is the dominant colour of the attached image? Reply with one word.");
  const reply = page.getByTestId("message-assistant").last();
  await expect(reply).toContainText(/red/i, { timeout: REPLY_TIMEOUT_MS });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute(
    "data-turn-state",
    "completed",
    { timeout: REPLY_TIMEOUT_MS },
  );
  evidence("live-image", {
    replyContainsRed: /red/i.test((await reply.textContent()) ?? ""),
    turnState: await lastTurnState(launched),
    attachmentsShown: await page.getByTestId("message-attachment").count(),
  });
  await screenshot(page, "live-image", "replied");
});
