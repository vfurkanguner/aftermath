// Chat paths and unlabeled fences (owner request 2026-12-11), on the real built app with the
// scripted agent: a path the agent names opens (its default app, a folder in Finder) or shows in
// Finder with one click, and a command in an unlabeled fence runs with ▶.
//
// How this can fail (written before the code):
// - a path that exists stays plain code, or a missing one gets buttons;
// - Open is offered for a script or an executable (`run.sh`, `/bin/ls`): opening would run it;
// - a click does not reach the host's `open` (the scripted-agent server logs each call to
//   `test-opens.log` instead of starting Finder), or reaches it with the wrong arguments;
// - the actions cannot be reached with the keyboard;
// - an unlabeled fence of commands gets no ▶, or prose / a labeled non-shell fence gets one;
// - ▶ on the unlabeled fence does not type and run its command in the chat's terminal.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { sendAndWait } from "./helpers/phase10";
import { disposeTracker, newTracker, openThreadPanel, p11, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW } from "./helpers/phase11";
import { waitForLine } from "./helpers/terminal";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
/** The terminal starts the owner's login shell; a first prompt can take a while. */
const TERMINAL_MS = 30_000;
/** Mirrors the server's `TEST_OPENS_FILE`. */
const OPENS_FILE = "test-opens.log";

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The `open` calls the server would have made, in order. */
const opens = (dataDir: string): string[][] => {
  const file = join(dataDir, OPENS_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as string[]);
};

test("chat-paths-open-reveal-and-unlabeled-run", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  mkdirSync(join(e.repo, "out"), { recursive: true });
  // Binary (NULs): an archive, not a text file for the Editor.
  writeFileSync(join(e.repo, "out", "app.zip"), Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]));
  writeFileSync(join(e.repo, "run.sh"), "echo install\n");
  git(e.repo, "add", ".");
  git(e.repo, "commit", "-q", "-m", "chat path fixtures");
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, "chat paths");
  const panel = await openThreadPanel(e.page, thread);
  await sendAndWait(e.page, e.dataDir, panel, thread.id, "chat-paths");

  const path = (p: string) => panel.locator(`[data-testid="chat-path"][data-path="${p}"]`);
  // A file: Open and Show in Finder (binary: no Editor). A folder: the same.
  await expect(path("out/app.zip")).toBeVisible({ timeout: UI_MS });
  await expect(path("out/app.zip").getByTestId("chat-path-open")).toHaveCount(1);
  await expect(path("out/app.zip").getByTestId("chat-path-editor")).toHaveCount(0);
  await expect(path("./out")).toHaveAttribute("data-kind", "dir");
  // A script and an executable: Show in Finder only.
  await expect(path("run.sh")).toHaveAttribute("data-openable", "false");
  await expect(path("run.sh").getByTestId("chat-path-open")).toHaveCount(0);
  await expect(path("run.sh").getByTestId("chat-path-reveal")).toHaveCount(1);
  await expect(path("/bin/ls").getByTestId("chat-path-open")).toHaveCount(0);
  // Nothing there: plain code.
  await expect(panel.getByText("out/missing.txt")).toBeVisible();
  await expect(path("out/missing.txt")).toHaveCount(0);
  await screenshot(e.page, "chat-paths-open-reveal-and-unlabeled-run", "paths");

  await path("out/app.zip").getByTestId("chat-path-open").click();
  await expect.poll(() => opens(e.dataDir).length, { timeout: UI_MS }).toBe(1);
  const [opened] = opens(e.dataDir);
  expect(opened).toHaveLength(1);
  expect(opened![0]!.endsWith("/out/app.zip")).toBe(true);

  // Keyboard: the folder's Show in Finder, focused and pressed.
  await path("./out").getByTestId("chat-path-reveal").focus();
  await e.page.keyboard.press("Enter");
  await expect.poll(() => opens(e.dataDir).length, { timeout: UI_MS }).toBe(2);
  const revealed = opens(e.dataDir)[1]!;
  expect(revealed[0]).toBe("-R");
  expect(revealed[1]!.endsWith("/out")).toBe(true);

  await path("run.sh").getByTestId("chat-path-reveal").click();
  await expect.poll(() => opens(e.dataDir).length, { timeout: UI_MS }).toBe(3);
  expect(opens(e.dataDir)[2]![0]).toBe("-R");

  // Fences: the unlabeled command block gets ▶; the prose block (its "Open" is not `open`, though the
  // case-insensitive volume would find /usr/bin/Open) and the python block do not.
  const blocks = panel.locator('[data-streamdown="code-block"]');
  await expect(blocks).toHaveCount(3);
  await expect(blocks.nth(0).getByTestId("code-run-button")).toHaveCount(1, { timeout: UI_MS });
  await expect(blocks.nth(1).getByTestId("code-run-button")).toHaveCount(0);
  await expect(blocks.nth(2).getByTestId("code-run-button")).toHaveCount(0);
  await blocks.nth(0).getByTestId("code-run-button").click();
  const terminal = e.page.getByTestId("terminal-panel");
  await expect(terminal).toHaveCount(1, { timeout: UI_MS });
  await waitForLine(terminal, "PATHS-2", TERMINAL_MS);
  await expect(blocks.nth(0).getByTestId("code-run-button")).toHaveAttribute("data-state", "sent");
  await screenshot(e.page, "chat-paths-open-reveal-and-unlabeled-run", "ran");
});
