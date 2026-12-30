import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { p14 } from "./helpers/phase14";
import { closeSettings, openSettings } from "./helpers/phase9";
import { addProject, FIXTURES_DIR, makeGitRepo } from "./helpers/project";

/*
 * Dictation in the composer (2026-12-03), on the real built app with the speech stand-in
 * (`e2e/fixtures/speech/stand-in.mjs`, AFTERMATH_TEST_SPEECH_HELPER) and, with it, the page's
 * synthetic microphone (silence in 100 ms chunks, `startFakeRecorder`): no real microphone, audio
 * capture, recogniser or model is touched, so the suite also runs inside the board's sandbox.
 *  - dictation-button-inserts: the mic button opens the panel round the composer, what is said shows in
 *    the input itself, and the second press leaves it there, spaced, without sending it.
 *  - dictation-hotkey-hold: holding ⌥Space dictates; letting go inserts.
 *  - dictation-escape-cancels: Esc drops a running dictation; nothing is inserted.
 *  - dictation-settings-language-words: Settings › Dictation lists the recogniser's languages and
 *    the words to expect; both reach the recogniser with the next dictation.
 *  - dictation-locale-unavailable: a language whose model this Mac isn't offered fails with its own
 *    message (locale-unavailable), not the download one.
 *  - dictation-whisper: Settings › Dictation's Whisper model is downloaded (pretended with the
 *    stand-in), then a dictation is told to run on it; until then, and once removed, on Apple's.
 *  - composer-hide-in-input: the hide button sits in the input's top right; it folds the composer,
 *    whose button floats at the chat column's bottom right (not over the new-chat screen's title).
 *  - dictation-hotkey-tap-inserts: a tap of ⌥Space starts, the next tap inserts (unsent).
 *  - dictation-done-button: the panel's Done inserts, unsent; a send word is just text.
 *  - dictation-send-button-while-speaking: the composer's own Send ends the dictation and sends it.
 *  - dictation-enter-sends: Enter while listening (focus still on the mic) inserts and sends.
 *  - dictation-second-pane: a dictation in a split pane goes to that pane; its ■ inserts there.
 *  - dictation-auto-send: after speech, a silence counts down round the panel, then the text is sent.
 *  - dictation-menu: the chevron beside the mic: language, microphone, sending after a silence, settings.
 *  - dictation-blocked: a refused permission says so in the panel's place, keeps what was typed, and
 *    opens System Settings.
 *  - dictation-auto-send-empty-final: the recogniser ends with an empty final after the silence
 *    (the legacy engine); the text the panel showed is still sent.
 *  - dictation-auto-send-escape: Esc during the countdown keeps listening; the text goes in unsent.
 *  - voice-command-send-undo: "gönder" on the command key waits with an Undo (Undo keeps the
 *    message), and a second "send" sends it once the window passes.
 *  - voice-command-not-a-command: an utterance that is no command goes into the composer as text.
 *  - voice-command-open-settings: "open settings" opens Settings at once.
 */

const { screenshot, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 10_000;
const STAND_IN = resolve(FIXTURES_DIR, "../speech/stand-in.mjs");
const DICTATED = "hello from the stand-in";

let apps: Launched[] = [];
let dirs: string[] = [];

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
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

/** A launched app with the speech stand-in, one git project and its draft open. */
const withDraft = async (
  env: Record<string, string> = {},
): Promise<{ page: Page; draft: Locator; speechLog: string; say: (text: string) => void }> => {
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-dictation-"));
  dirs.push(scratch);
  const speechLog = join(scratch, "speech.log");
  const sayFile = join(scratch, "say.txt");
  const launched = await launchApp({
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
    AFTERMATH_TEST_SPEECH_HELPER: STAND_IN,
    AFTERMATH_TEST_SPEECH_LOG: speechLog,
    AFTERMATH_TEST_SPEECH_SAY: sayFile,
    ...env,
  });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  await addProject(launched, repo);
  const draft = launched.page.locator('[data-panel-kind="draft"]').first();
  await expect(draft.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return { page: launched.page, draft, speechLog, say: (text) => writeFileSync(sayFile, text) };
};

/**
 * A press shorter than the app's tap threshold (`hotkey.ts` TAP_MS, 300 ms) is a tap: the session
 * keeps listening as a toggle. With a warm recogniser the stand-in's first text can come sooner
 * than that, so a hold waits out the threshold before letting go.
 */
const HOLD_MS = 450;
const holdPastTap = async (page: Page, since: number): Promise<void> => {
  const left = HOLD_MS - (Date.now() - since);
  if (left > 0) await page.waitForTimeout(left);
};

/** Holds the voice command key (⌥⇧Space) until the stand-in hears audio, then lets go. */
const speakCommand = async (page: Page): Promise<void> => {
  await page.keyboard.down("Alt");
  await page.keyboard.down("Shift");
  await page.keyboard.down("Space");
  const pressed = Date.now();
  const bar = page.getByTestId("voice-command-bar");
  await expect(bar).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("voice-command-heard")).toContainText("hello", { timeout: UI_MS });
  await holdPastTap(page, pressed);
  await page.keyboard.up("Space");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Alt");
  await expect(bar).toBeHidden({ timeout: UI_MS });
};

/** The commands the stand-in received, audio as byte counts. */
const commands = (speechLog: string): Array<Record<string, unknown>> => {
  try {
    return readFileSync(speechLog, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};

/** Turns "Send when I stop talking" off, so a dictation goes on until the test ends it. */
const keepListening = async (page: Page, draft: Locator): Promise<void> => {
  await draft.getByTestId("composer-input").click();
  await draft.getByTestId("dictation-options").click();
  const quiet = page.getByTestId("dictation-send-when-quiet");
  await quiet.click();
  await expect(quiet).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("dictation-menu")).toBeHidden({ timeout: UI_MS });
};

test("dictation-button-inserts", async () => {
  const { page, draft, speechLog } = await withDraft();
  await keepListening(page, draft);
  const input = draft.getByTestId("composer-input");
  await input.fill("Note:");
  // The glyph is decorative and stays the mic: the panel says it listens, the label what a press does.
  const glyph = draft.getByTestId("dictation-button").locator('svg[data-slot="icon"]');
  await expect(glyph).toHaveAttribute("data-icon", "mic");
  await draft.getByTestId("dictation-button").click();
  const tray = draft.getByTestId("dictation-panel");
  await expect(tray).toBeVisible({ timeout: UI_MS });
  await expect(tray).toHaveAttribute("data-phase", "listening", { timeout: UI_MS });
  await expect(glyph).toHaveAttribute("aria-hidden", "true");
  await expect(draft.getByTestId("dictation-button")).toHaveAttribute("aria-label", "Stop dictation");
  // The synthetic microphone's audio reaches the stand-in; its text shows live.
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  // The words stand in the input itself, after what was typed.
  await expect(input).toHaveValue(`Note: ${DICTATED}`);
  await expect(draft.getByTestId("dictation-status")).toHaveText("Listening");
  await screenshot(page, "dictation-button-inserts", "listening");
  await draft.getByTestId("dictation-button").click();
  await expect(tray).toBeHidden({ timeout: UI_MS });
  // At the caret (the end), one space from the word before, and not sent.
  await expect(input).toHaveValue(`Note: ${DICTATED}`);
  await expect(draft.getByTestId("composer-send")).toBeEnabled();
  const log = commands(speechLog);
  expect(log.some((c) => c.type === "audio" && (c.bytes as number) > 0)).toBe(true);
  expect(log.filter((c) => c.type === "stop")).toHaveLength(1);
});

test("dictation-hotkey-hold", async () => {
  const { page, draft } = await withDraft();
  const input = draft.getByTestId("composer-input");
  await input.click();
  await page.keyboard.down("Alt");
  await page.keyboard.down("Space");
  const pressed = Date.now();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await holdPastTap(page, pressed);
  await page.keyboard.up("Space");
  await page.keyboard.up("Alt");
  await expect(draft.getByTestId("dictation-panel")).toBeHidden({ timeout: UI_MS });
  // ⌥Space typed nothing of its own (no no-break space): only the dictated text.
  await expect(input).toHaveValue(DICTATED);
});

test("dictation-escape-cancels", async () => {
  const { page, draft, speechLog } = await withDraft();
  const input = draft.getByTestId("composer-input");
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(draft.getByTestId("dictation-panel")).toBeHidden({ timeout: UI_MS });
  await expect(input).toHaveValue("");
  await expect.poll(() => commands(speechLog).some((c) => c.type === "cancel"), { timeout: UI_MS }).toBe(true);
  // The draft is still there (Esc reached no panel or dialog).
  await expect(draft).toBeVisible();
});

test("dictation-settings-language-words", async () => {
  const { page, draft, speechLog } = await withDraft();
  await openSettings(page, "voice");
  const section = page.getByTestId("settings-dictation");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await expect(section.getByTestId("dictation-hotkey")).toHaveText("⌥Space");
  await section.getByTestId("dictation-locale").click();
  // The recogniser's own list (the stand-in's), each language in itself, installed ones marked.
  // Matched by tag: the names are ICU's and may change wording between Chromium versions.
  await expect(page.getByTestId("dictation-locale-en-US")).toContainText("· installed", { timeout: UI_MS });
  await expect(page.getByTestId("dictation-locale-tr-TR")).toHaveText("Türkçe");
  await page.getByTestId("dictation-locale-tr-TR").click();
  const words = section.getByTestId("dictation-words");
  await words.fill("Aftermath\nSpeechAnalyzer");
  await words.blur();
  await screenshot(page, "dictation-settings-language-words", "settings");
  // Close Settings (Escape: it is a modal) and dictate in the draft: the choice reaches the recogniser.
  await closeSettings(page);
  await expect(section).toBeHidden({ timeout: UI_MS });
  await expect(draft.getByTestId("dictation-button")).toBeVisible({ timeout: UI_MS });
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello", { timeout: UI_MS });
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("composer-input")).toHaveValue(DICTATED, { timeout: UI_MS });
  const start = commands(speechLog).find((c) => c.type === "start");
  expect(start?.locale).toBe("tr-TR");
  expect(start?.words).toEqual(["Aftermath", "SpeechAnalyzer"]);
});

test("dictation-locale-unavailable", async () => {
  const { page, draft, speechLog } = await withDraft();
  // A language the recogniser lists but this Mac isn't offered a model for (the stand-in's is-IS):
  // its own message, not the download failure's.
  await openSettings(page, "voice");
  await page.getByTestId("settings-dictation").getByTestId("dictation-locale").click();
  await page.getByTestId("dictation-locale-is-IS").click();
  await closeSettings(page);
  await draft.getByTestId("dictation-button").click();
  const error = draft.getByTestId("dictation-error");
  await expect(error).toContainText("This Mac doesn't offer an on-device speech model for this language", { timeout: UI_MS });
  await expect(error).not.toContainText("couldn't be downloaded");
  await screenshot(page, "dictation-locale-unavailable", "error");
  expect(commands(speechLog).find((c) => c.type === "start")?.locale).toBe("is-IS");
  await expect(draft.getByTestId("composer-input")).toHaveValue("");
});

test("dictation-whisper", async () => {
  const { page, draft, speechLog } = await withDraft();
  const input = draft.getByTestId("composer-input");
  const model = page.getByTestId("whisper-status");
  /** Dictates once and returns the recogniser's `start`. */
  const dictate = async (nth: number): Promise<Record<string, unknown> | undefined> => {
    await input.fill("");
    await dictateWithButton(draft);
    await draft.getByTestId("dictation-button").click();
    await expect(input).toHaveValue(DICTATED, { timeout: UI_MS });
    return commands(speechLog).filter((c) => c.type === "start")[nth];
  };

  // Chosen but not downloaded: Apple's recogniser runs.
  await openSettings(page, "voice");
  await page.getByTestId("dictation-engine").click();
  await page.getByTestId("dictation-engine-whisper").click();
  await expect(model).toHaveAttribute("data-state", "absent", { timeout: UI_MS });
  await screenshot(page, "dictation-whisper", "absent");
  await closeSettings(page);
  expect(await dictate(0)).not.toHaveProperty("whisper");

  await openSettings(page, "voice");
  await page.getByTestId("whisper-download").click();
  await expect(model).toHaveAttribute("data-state", "ready", { timeout: UI_MS });
  await screenshot(page, "dictation-whisper", "ready");
  await closeSettings(page);
  expect((await dictate(1))?.whisper).toContain("speech-models");

  // Removed: back to Apple's.
  await openSettings(page, "voice");
  await page.getByTestId("whisper-remove").click();
  await expect(model).toHaveAttribute("data-state", "absent", { timeout: UI_MS });
  // By its button: the first Escape after Remove (which leaves the page) closes nothing.
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  expect(await dictate(2)).not.toHaveProperty("whisper");
});

/** Starts a dictation with the mic button and waits for the stand-in's live text. */
const dictateWithButton = async (draft: Locator): Promise<void> => {
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
};

test("dictation-hotkey-tap-inserts", async () => {
  const { page, draft } = await withDraft();
  const input = draft.getByTestId("composer-input");
  await input.click();
  // A tap (under the hold threshold) keeps it listening as a toggle.
  await page.keyboard.press("Alt+Space");
  const tray = draft.getByTestId("dictation-panel");
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await expect(tray).toHaveAttribute("data-phase", "listening");
  // The next tap stops and inserts, unsent.
  await page.keyboard.press("Alt+Space");
  await expect(tray).toBeHidden({ timeout: UI_MS });
  await expect(input).toHaveValue(DICTATED);
  await expect(draft.getByTestId("composer-send")).toBeEnabled();
});

test("dictation-done-button", async () => {
  const { page, draft, say } = await withDraft();
  const input = draft.getByTestId("composer-input");
  await keepListening(page, draft);
  say("Devam et gönder");
  await dictateWithButton(draft);
  await screenshot(page, "dictation-done-button", "listening");
  await draft.getByTestId("dictation-done").click();
  await expect(draft.getByTestId("dictation-panel")).toBeHidden({ timeout: UI_MS });
  // "gönder" is a word like any other: inserted as said, nothing sent.
  await expect(input).toHaveValue("Devam et gönder");
  await expect(draft).toBeVisible();
});

test("dictation-send-button-while-speaking", async () => {
  const { page, draft, say } = await withDraft();
  say("Sent with the button");
  await dictateWithButton(draft);
  await draft.getByTestId("composer-send").click();
  await expect(page.getByText("Sent with the button", { exact: true }).first()).toBeVisible({ timeout: UI_MS });
});

test("dictation-enter-sends", async () => {
  const { page, draft, say } = await withDraft();
  say("Sent with Enter");
  // Focus stays on the mic button after the click: Enter still means stop, insert and send.
  await dictateWithButton(draft);
  await page.keyboard.press("Enter");
  await expect(page.getByText("Sent with Enter", { exact: true }).first()).toBeVisible({ timeout: UI_MS });
});

test("dictation-second-pane", async () => {
  const { page, draft } = await withDraft();
  await keepListening(page, draft);
  const firstId = await draft.getAttribute("data-panel-id");
  await draft.getByTestId("composer-input").click();
  await page.keyboard.press("Meta+Backslash");
  const drafts = page.locator('[data-panel-kind="draft"]');
  await expect(drafts).toHaveCount(2, { timeout: UI_MS });
  const second = page.locator(`[data-panel-kind="draft"]:not([data-panel-id="${firstId}"])`);
  await second.getByTestId("composer-input").click();
  // The dictation key acts on the active pane: the panel and ■ are the second pane's only.
  await page.keyboard.press("Alt+Space");
  await expect(second.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await expect(draft.getByTestId("dictation-panel")).toHaveCount(0);
  await expect(second.getByTestId("dictation-button")).toHaveAttribute("aria-pressed", "true");
  await screenshot(page, "dictation-second-pane", "listening");
  await second.getByTestId("dictation-button").click();
  await expect(second.getByTestId("dictation-panel")).toBeHidden({ timeout: UI_MS });
  await expect(second.getByTestId("composer-input")).toHaveValue(DICTATED);
  await expect(draft.getByTestId("composer-input")).toHaveValue("");
});

test("dictation-auto-send", async () => {
  const { page, draft, say } = await withDraft();
  say("Auto sent after a silence");
  const tray = draft.getByTestId("dictation-panel");
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  // The stand-in says nothing more and the synthetic microphone is silent: a countdown.
  await expect(tray).toHaveAttribute("data-send", "countdown", { timeout: UI_MS });
  await expect(draft.getByTestId("dictation-status")).toHaveText(/^Sending in \ds$/);
  // One way out is left while it counts: keep the text here.
  await expect(draft.getByTestId("dictation-cancel")).toHaveText(/^Keep editing/);
  await expect(draft.getByTestId("dictation-done")).toHaveCount(0);
  await screenshot(page, "dictation-auto-send", "countdown");
  await expect(page.getByText("Auto sent after a silence", { exact: true }).first()).toBeVisible({ timeout: UI_MS });
});

test("dictation-auto-send-empty-final", async () => {
  // The legacy recogniser (Turkish) ends a request that heard seconds of silence with an empty
  // final: the auto-send still sends what the panel showed.
  const { page, draft } = await withDraft({ AFTERMATH_TEST_SPEECH_EMPTY_FINAL: "1" });
  const tray = draft.getByTestId("dictation-panel");
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await expect(tray).toHaveAttribute("data-send", "countdown", { timeout: UI_MS });
  await expect(page.getByText(DICTATED, { exact: true }).first()).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("dictation-error")).toHaveCount(0);
});

test("dictation-auto-send-escape", async () => {
  const { page, draft } = await withDraft();
  const input = draft.getByTestId("composer-input");
  const tray = draft.getByTestId("dictation-panel");
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await expect(tray).toHaveAttribute("data-send", "countdown", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  // Still listening, no countdown, and well past the silence nothing was sent.
  await expect(tray).toHaveAttribute("data-phase", "listening");
  await expect(tray).toHaveAttribute("data-send", "none");
  await page.waitForTimeout(5_000);
  await expect(tray).toBeVisible();
  await draft.getByTestId("dictation-done").click();
  await expect(tray).toBeHidden({ timeout: UI_MS });
  await expect(input).toHaveValue(DICTATED);
  await expect(draft).toBeVisible();
});

test("dictation-menu", async () => {
  const { page, draft, speechLog } = await withDraft();
  await draft.getByTestId("composer-input").click();
  await draft.getByTestId("dictation-options").click();
  const menu = page.getByTestId("dictation-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  // The Mac's own language first, checked; the others wait one step further.
  await expect(menu.getByTestId("dictation-language-en-US")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await expect(menu.getByTestId("dictation-language-tr-TR")).toHaveCount(0);
  const quiet = menu.getByTestId("dictation-send-when-quiet");
  await expect(quiet).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByTestId("dictation-microphone")).toContainText("Same as your Mac");
  await screenshot(page, "dictation-menu", "open");
  // The switch flips in place: the menu stays.
  await quiet.click();
  await expect(quiet).toHaveAttribute("aria-checked", "false");
  await menu.getByTestId("dictation-more-languages").click();
  await page.getByTestId("dictation-language-tr-TR").click();
  await expect(menu).toBeHidden({ timeout: UI_MS });
  // Both reach the next dictation: it listens in Turkish, and a silence no longer sends.
  await draft.getByTestId("dictation-button").click();
  await expect(draft.getByTestId("dictation-live")).toContainText("hello from", { timeout: UI_MS });
  await expect(draft.getByTestId("dictation-options")).toBeDisabled();
  expect(commands(speechLog).find((c) => c.type === "start")?.locale).toBe("tr-TR");
  await page.waitForTimeout(5_000);
  await expect(draft.getByTestId("dictation-panel")).toHaveAttribute("data-send", "none");
  await page.keyboard.press("Escape");
  await expect(draft.getByTestId("dictation-panel")).toBeHidden({ timeout: UI_MS });
  await draft.getByTestId("dictation-options").click();
  await menu.getByTestId("dictation-settings").click();
  await expect(page.getByTestId("settings-dictation").getByTestId("dictation-auto-send")).toContainText("Off", { timeout: UI_MS });
});

test("dictation-blocked", async () => {
  const { page, draft } = await withDraft({ AFTERMATH_TEST_SPEECH_ERROR: "speech-denied" });
  const app = apps.at(-1)!.app;
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { openedByTest: string[] }).openedByTest = opened;
    shell.openExternal = async (url: string) => void opened.push(url);
  });
  const input = draft.getByTestId("composer-input");
  await input.fill("Yes, use a pretend clock.");
  await draft.getByTestId("dictation-button").click();
  const error = draft.getByTestId("dictation-error");
  await expect(error).toContainText("Speech recognition is off", { timeout: UI_MS });
  await expect(error).toContainText("To dictate, allow Aftermath in System Settings");
  await expect(input).toHaveValue("Yes, use a pretend clock.");
  await screenshot(page, "dictation-blocked", "blocked");
  await page.waitForTimeout(6_000);
  await expect(error).toBeVisible();
  await error.getByTestId("dictation-open-settings").click();
  await expect
    .poll(() => app.evaluate(() => (globalThis as unknown as { openedByTest: string[] }).openedByTest), { timeout: UI_MS })
    .toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"]);
  // It waits for the owner; dismissed, the composer is as it was.
  await error.getByRole("button", { name: "Dismiss" }).click();
  await expect(error).toHaveCount(0);
  await expect(input).toHaveValue("Yes, use a pretend clock.");
});

test("composer-hide-in-input", async () => {
  const { page, draft } = await withDraft();
  // The draft is the Home v2 screen (new chat screen card): its title, and the composer inside it.
  const home = draft.getByTestId("draft-thread");
  await expect(home.getByRole("heading", { name: "What should we build?" })).toBeVisible({ timeout: UI_MS });
  await expect(home.getByTestId("composer")).toBeVisible();
  const input = draft.getByTestId("composer-input");
  const hide = draft.getByTestId("composer-hide");
  await expect(hide).toHaveAttribute("aria-label", "Hide composer");
  // Pinned inside the input's top right corner.
  const box = await input.boundingBox();
  const at = await hide.boundingBox();
  expect(box !== null && at !== null).toBe(true);
  if (box !== null && at !== null) {
    expect(at.y).toBeGreaterThanOrEqual(box.y);
    expect(at.y + at.height).toBeLessThanOrEqual(box.y + box.height / 2 + at.height);
    expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width);
    expect(at.x).toBeGreaterThan(box.x + box.width / 2);
  }
  // The composer with the hide button in the input, and the mic with its language chevron.
  await screenshot(page, "composer-hide-in-input", "open");
  await hide.click();
  await expect(draft.getByTestId("composer")).toBeHidden({ timeout: UI_MS });
  const show = draft.getByTestId("composer-show");
  await expect(show).toBeVisible();
  // Focus moved to the floating button, not to the page.
  await expect(show).toBeFocused();
  // Folded, the rest of the Home v2 screen stays.
  const title = home.getByRole("heading", { name: "What should we build?" });
  await expect(title).toBeVisible();
  // The composer sits mid-screen here, but its folded button floats at the chat column's bottom
  // right, as in a thread: not over the title (review finding f5ee163c9).
  const column = await draft.getByTestId("chat-column").boundingBox();
  const fab = await show.boundingBox();
  const titleBox = await title.boundingBox();
  expect(column !== null && fab !== null && titleBox !== null).toBe(true);
  if (column !== null && fab !== null && titleBox !== null) {
    const fromBottom = column.y + column.height - (fab.y + fab.height);
    const fromRight = column.x + column.width - (fab.x + fab.width);
    expect(fromBottom).toBeGreaterThanOrEqual(0);
    expect(fromBottom).toBeLessThanOrEqual(48);
    expect(fromRight).toBeGreaterThanOrEqual(0);
    expect(fromRight).toBeLessThanOrEqual(48);
    expect(fab.y).toBeGreaterThan(titleBox.y + titleBox.height);
  }
  await screenshot(page, "composer-hide-in-input", "folded");
  await show.click();
  await expect(input).toBeVisible({ timeout: UI_MS });
  await expect(show).toBeHidden();
  // Unfolded, back in place on the Home v2 screen, with the row under it and the hide button again.
  await expect(home.getByTestId("composer")).toBeVisible();
  await expect(home.getByTestId("composer-under").getByTestId("composer-project")).toBeVisible();
  await expect(hide).toBeVisible();
});

test("voice-command-send-undo", async () => {
  const { page, draft, speechLog, say } = await withDraft();
  const input = draft.getByTestId("composer-input");
  await input.fill("Hello from a voice command");
  say("Gönder.");
  await speakCommand(page);
  const toast = page.getByTestId("voice-toast");
  await expect(toast).toHaveAttribute("data-kind", "pending", { timeout: UI_MS });
  await screenshot(page, "voice-command-send-undo", "pending");
  await page.getByTestId("voice-toast-undo").click();
  await expect(toast).toHaveText(/Cancelled/);
  // Well past the window: nothing was sent.
  await page.waitForTimeout(3_500);
  await expect(input).toHaveValue("Hello from a voice command");
  // The command phrases reached the recogniser as words to expect.
  const start = commands(speechLog).find((c) => c.type === "start");
  expect(start?.words).toEqual(expect.arrayContaining(["send", "gönder", "new chat"]));
  // Again, and let it run.
  say("send");
  await speakCommand(page);
  await expect(toast).toHaveAttribute("data-kind", "pending", { timeout: UI_MS });
  await expect(toast).toHaveText(/Sent/, { timeout: 6_000 });
  await expect(page.getByText("Hello from a voice command").first()).toBeVisible({ timeout: UI_MS });
});

test("voice-command-not-a-command", async () => {
  const { page, draft, say } = await withDraft();
  await draft.getByTestId("composer-input").click();
  say("refactor the parser");
  await speakCommand(page);
  await expect(page.getByTestId("voice-toast")).toContainText("Not a command", { timeout: UI_MS });
  await expect(draft.getByTestId("composer-input")).toHaveValue("refactor the parser");
});

test("voice-command-open-settings", async () => {
  const { page, say } = await withDraft();
  say("open settings");
  await speakCommand(page);
  await expect(page.getByTestId("settings-panel")).toBeVisible({ timeout: UI_MS });
  // Opens on General; the hotkeys are on the Voice tab.
  await expect(page.getByTestId("settings-panel")).toHaveAttribute("data-tab", "general");
  await page.locator('[data-testid="settings-tab"][data-tab="voice"]').click();
  await expect(page.getByTestId("settings-dictation").getByTestId("dictation-command-hotkey")).toHaveText("⌥⇧Space");
});
