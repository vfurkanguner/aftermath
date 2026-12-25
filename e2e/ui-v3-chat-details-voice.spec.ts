import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { workspace } from "./helpers/board";
import { launchApp, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { addProject, FIXTURES_DIR, makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * UI v3 P8d, on the real built app with the scripted agent:
 *  - chat-details-panel: the header's info button opens the chat's details (agent and model,
 *    account, machine, branch, card, usage by turn, dates, pinned files); Rename, Pin / Unpin,
 *    Move to project and Archive / Unarchive work and reach the server.
 *  - voice-mode-loop: driven by the scripted speech source (`e2e/fixtures/speech/stand-in.mjs`, the
 *    page's synthetic microphone) and the speech-out stand-in (AFTERMATH_TEST_SPEECH_OUT_LOG: each
 *    utterance is logged, never spoken). End and a window blur stop it; a full loop listens, sends
 *    when the speaker falls silent, thinks, reads the reply aloud and listens again; Mute closes
 *    the microphone; a turn that stops for approval ends voice mode with a notice.
 *
 * How this can fail (written before the code): the info button opens nothing, or the panel shows a
 * thread's facts wrong; rename / pin / move / archive change nothing on the server, or an archived
 * chat stays in the sidebar; voice mode sends nothing, sends before the silence, never reads the
 * reply, reads it but never listens again, keeps listening after End, a blur or Mute, or keeps
 * going while the agent waits for an approval.
 */

const { screenshot, record, writeReport } = createReporter("ui-v3-chat-details-voice");
const CONNECT_MS = 20_000;
const UI_MS = 10_000;
const TURN_MS = 30_000;
const STAND_IN = resolve(FIXTURES_DIR, "../speech/stand-in.mjs");

let apps: Launched[] = [];
let dirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  } finally {
    apps = [];
    dirs = [];
  }
});
test.afterAll(() => writeReport());

type ThreadView = {
  id: string;
  projectId: string;
  title: string;
  hidden: boolean;
  status: string;
  archivedAt?: string;
  pinnedFiles?: string[];
};
type Ws = { projects: { project: { id: string; name: string }; threads: ThreadView[] }[] };

const threadOf = async (page: Page, threadId: string): Promise<ThreadView | undefined> =>
  ((await workspace(page)) as unknown as Ws).projects.flatMap((p) => p.threads).find((t) => t.id === threadId);

/** A launched app, `projects` git projects, and the first project's draft. */
const launch = async (env: Record<string, string>, projects = 1): Promise<{ page: Page; repos: string[] }> => {
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, ...env });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repos: string[] = [];
  for (let i = 0; i < projects; i++) {
    const repo = makeGitRepo();
    dirs.push(dirname(repo));
    repos.push(repo);
    await addProject(launched, repo);
  }
  return { page: launched.page, repos };
};

/** Sends `text` from the first draft; resolves the thread panel and its id once the reply shows. */
const firstChat = async (page: Page, text: string): Promise<{ panel: Locator; threadId: string }> => {
  const draft = page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await draft.getByTestId("composer-input").fill(text);
  await draft.getByTestId("composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-panel-kind="thread"]').first();
  await expect(panel.getByText(`You said: ${text}`)).toBeVisible({ timeout: TURN_MS });
  const threadId = await panel.getAttribute("data-thread-id");
  if (threadId !== null) return { panel, threadId };
  const ws = (await workspace(page)) as unknown as Ws;
  const id = ws.projects.flatMap((p) => p.threads)[0]?.id;
  if (id === undefined) throw new Error("no thread");
  return { panel, threadId: id };
};

test("chat-details-panel", async () => {
  test.setTimeout(120_000);
  const { page } = await launch({}, 2);
  const { panel, threadId } = await firstChat(page, "echo details please");
  const ws = (await workspace(page)) as unknown as Ws;
  const [first, second] = ws.projects.map((p) => p.project);
  if (first === undefined || second === undefined) throw new Error("two projects expected");
  const home = (await threadOf(page, threadId))?.projectId;

  await panel.getByTestId("chat-details-toggle").click();
  const details = page.getByTestId("chat-details");
  await expect(details).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("chat-details-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(details.getByTestId("chat-details-agent")).toContainText("·");
  await expect(details.getByTestId("chat-details-machine")).toContainText("This Mac");
  await expect(details.getByTestId("chat-details-branch")).toContainText(/main|master/, { timeout: UI_MS });
  await expect(details.getByTestId("chat-details-card")).toContainText("No linked card");
  await expect(details.getByTestId("chat-details-created")).not.toBeEmpty();
  await expect(details.getByTestId("chat-details-turn-usage").first()).toContainText("echo details please", { timeout: UI_MS });
  await screenshot(page, "chat-details-panel", "open");

  // Rename: the header's title follows.
  await details.getByTestId("chat-details-rename").click();
  await details.getByTestId("chat-details-rename-input").fill("Renamed from details");
  await details.getByTestId("chat-details-rename-save").click();
  await expect(panel.getByTestId("chat-title")).toHaveText("Renamed from details", { timeout: UI_MS });

  // Pin: a path outside the checkout is refused in place; a good one is stored, then unpinned.
  await details.getByTestId("chat-details-pin-input").fill("../outside.ts");
  await details.getByTestId("chat-details-pin-add").click();
  await expect(details.getByRole("alert")).toBeVisible();
  await details.getByTestId("chat-details-pin-input").fill("./src/app.ts");
  await details.getByTestId("chat-details-pin-add").click();
  await expect(details.getByTestId("chat-details-pinned-file")).toHaveText("src/app.ts", { timeout: UI_MS });
  await expect.poll(async () => (await threadOf(page, threadId))?.pinnedFiles, { timeout: UI_MS }).toEqual(["src/app.ts"]);
  // The server checks paths too.
  expect((await rawRpc(page, "SetThreadPinnedFiles", { threadId, paths: ["/etc/passwd"] })).ok).toBe(false);
  await details.getByTestId("chat-details-unpin").click();
  await expect(details.getByTestId("chat-details-pinned-file")).toHaveCount(0, { timeout: UI_MS });

  // Archive: out of the sidebar (hidden), back on Unarchive.
  await details.getByTestId("chat-details-archive").click();
  await expect(details.getByTestId("chat-details-archived")).toBeVisible({ timeout: UI_MS });
  await expect.poll(async () => (await threadOf(page, threadId))?.hidden, { timeout: UI_MS }).toBe(true);
  expect(typeof (await threadOf(page, threadId))?.archivedAt).toBe("string");
  await details.getByTestId("chat-details-archive").click();
  await expect(details.getByTestId("chat-details-archived")).toBeHidden({ timeout: UI_MS });
  await expect.poll(async () => (await threadOf(page, threadId))?.hidden, { timeout: UI_MS }).toBe(false);

  // Move to the other project: the server moves it; the panel stays on the chat.
  const target = home === first.id ? second : first;
  await details.getByTestId("chat-details-move-project").click();
  await page.locator(`[data-testid="chat-details-move-option"][data-project-id="${target.id}"]`).click();
  await details.getByTestId("chat-details-move").click();
  await expect.poll(async () => (await threadOf(page, threadId))?.projectId, { timeout: UI_MS }).toBe(target.id);
  await expect(details.getByTestId("chat-details-error")).toBeHidden();
  // Moving it to where it is is refused.
  const same = await rawRpc(page, "MoveThreadToProject", { threadId, projectId: target.id });
  expect(same.ok).toBe(false);

  // × closes it.
  await details.getByTestId("chat-details-close").click();
  await expect(details).toBeHidden();
});

/** The stand-ins' logs as JSON lines. */
const lines = (file: string): Array<Record<string, unknown>> => {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};

test("voice-mode-loop", async () => {
  test.setTimeout(150_000);
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-voice-"));
  dirs.push(scratch);
  const speechLog = join(scratch, "speech.log");
  const sayFile = join(scratch, "say.txt");
  const spokenLog = join(scratch, "spoken.log");
  const { page } = await launch({
    AFTERMATH_TEST_SPEECH_HELPER: STAND_IN,
    AFTERMATH_TEST_SPEECH_LOG: speechLog,
    AFTERMATH_TEST_SPEECH_SAY: sayFile,
    AFTERMATH_TEST_SPEECH_OUT_LOG: spokenLog,
  });
  const { panel, threadId } = await firstChat(page, "echo first");
  const starts = () => lines(speechLog).filter((c) => c.type === "start").length;
  const cancels = () => lines(speechLog).filter((c) => c.type === "cancel").length;
  const overlay = panel.getByTestId("voice-overlay");

  // The button shows on an idle chat with nothing typed, and goes once something is.
  const button = panel.getByTestId("composer-voice-mode");
  await expect(button).toBeVisible({ timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("typing");
  await expect(button).toBeHidden();
  await panel.getByTestId("composer-input").fill("");

  // End: listening (live text), then End closes the microphone and gives the composer back.
  await button.click();
  await expect(overlay).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("composer")).toBeHidden();
  await expect(overlay).toHaveAttribute("data-state", "listening");
  await expect(panel.getByTestId("voice-transcript")).toContainText("hello", { timeout: UI_MS });
  await screenshot(page, "voice-mode-loop", "listening");
  await panel.getByTestId("voice-end").click();
  await expect(overlay).toBeHidden({ timeout: UI_MS });
  await expect(panel.getByTestId("composer")).toBeVisible();
  await expect.poll(cancels, { timeout: UI_MS }).toBe(1);

  // The window losing focus ends it, sending nothing.
  await button.click();
  await expect(overlay).toHaveAttribute("data-state", "listening", { timeout: UI_MS });
  await expect(panel.getByTestId("voice-transcript")).toContainText("hello", { timeout: UI_MS });
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(overlay).toBeHidden({ timeout: UI_MS });
  await expect.poll(cancels, { timeout: UI_MS }).toBe(2);

  // The loop: what is said is sent after the silence, the reply is read aloud, it listens again.
  writeFileSync(sayFile, "echo voice works");
  const startsBefore = starts();
  // Every state the overlay shows, in order (a quick agent passes through some in a blink).
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __voiceStates: string[] }).__voiceStates = seen;
    new MutationObserver(() => {
      const state = document.querySelector('[data-testid="voice-overlay"]')?.getAttribute("data-state");
      const text = document.querySelector('[data-testid="voice-transcript"]')?.textContent ?? "";
      const entry = `${state}:${text}`;
      if (state !== undefined && state !== null && seen.at(-1) !== entry) seen.push(entry);
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  const states = () => page.evaluate(() => (window as unknown as { __voiceStates: string[] }).__voiceStates.map((s) => s.split(":")[0]));
  await button.click();
  await expect
    .poll(() => lines(spokenLog).map((l) => l.text), { timeout: TURN_MS })
    .toEqual(["You said: echo voice works"]);
  // Listening again after the reply: a new utterance started.
  await expect.poll(starts, { timeout: UI_MS }).toBe(startsBefore + 2);
  await expect(overlay).toHaveAttribute("data-state", "listening", { timeout: UI_MS });
  await expect(panel.getByText("You said: echo voice works")).toBeVisible();
  // Listening, then thinking on what was said, then speaking the reply, then listening again.
  const seen = [...new Set(await states())];
  expect(seen).toEqual(["listening", "thinking", "speaking"]);
  const log = await page.evaluate(() => (window as unknown as { __voiceStates: string[] }).__voiceStates);
  expect(log.find((e) => e.startsWith("thinking:"))).toBe("thinking:echo voice works");
  expect(log.find((e) => e.startsWith("speaking:"))?.trim()).toBe("speaking:You said: echo voice works");
  expect(log.at(-1)?.startsWith("listening:")).toBe(true);

  // Mute: the microphone closes; nothing more is heard or sent until Unmute.
  await panel.getByTestId("voice-mute").click();
  await expect(overlay).toHaveAttribute("data-state", "muted", { timeout: UI_MS });
  await expect(panel.getByTestId("voice-mute")).toHaveAttribute("aria-pressed", "true");
  const startsMuted = starts();
  await page.waitForTimeout(2_500);
  expect(starts()).toBe(startsMuted);

  // A turn that stops for approval ends voice mode with a notice.
  expect((await rawRpc(page, "SetPermissionMode", { threadId, mode: "ask" })).ok).toBe(true);
  writeFileSync(sayFile, "edit-inside please");
  await panel.getByTestId("voice-mute").click();
  await expect(overlay).toHaveAttribute("data-state", "listening", { timeout: UI_MS });
  await expect(overlay).toBeHidden({ timeout: TURN_MS });
  await expect(panel.getByTestId("voice-notice")).toContainText("approval");
  await expect.poll(async () => (await threadOf(page, threadId))?.status, { timeout: UI_MS }).toBe("awaiting-approval");
  // Only the one reply was ever read aloud.
  expect(lines(spokenLog)).toHaveLength(1);
  await screenshot(page, "voice-mode-loop", "approval");
});
