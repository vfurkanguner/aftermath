// AFT-612: card runs load only the plugins and hooks a project chose, not the owner's whole user
// setup. Board settings › Advanced › Agents › More shows what board runs load: the owner's
// installed plugins, none ticked by default, which of them bring hooks or are on in the owner's
// chats, and the owner's own hook events, which never run in board runs. A tick is saved for the
// project and is still there when the sheet opens again.
//
// How this can fail (written before the code):
// - the section is missing, or a plugin the owner has on for chats shows ticked for board runs;
// - the owner's user hooks are not named (the owner cannot tell they are left out);
// - a tick is not saved, or comes back unticked when the sheet opens again;
// - a plugin is shown twice, or one installed is left out.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { makeScratchHome } from "./helpers/launch";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const ALLOWED = "tidy@kit";
const NOISY = "loud@kit";

/** A scratch HOME whose ~/.claude has two installed plugins (both on for chats, one with hooks) and user hooks. */
function seedHome(): { root: string; home: string } {
  const { root, home } = makeScratchHome();
  const config = join(home, ".claude");
  const tidy = join(config, "plugins", "cache", "kit", "tidy", "1.0.0");
  const loud = join(config, "plugins", "cache", "kit", "loud", "1.0.0");
  for (const dir of [tidy, loud]) mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(tidy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tidy", description: "A quiet helper." }));
  writeFileSync(join(loud, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "loud", description: "Injects text into every session." }));
  mkdirSync(join(loud, "hooks"), { recursive: true });
  writeFileSync(join(loud, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [] } }));
  writeFileSync(
    join(config, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        [ALLOWED]: [{ scope: "user", installPath: tidy, version: "1.0.0" }],
        [NOISY]: [{ scope: "user", installPath: loud, version: "1.0.0" }],
      },
    }),
  );
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      enabledPlugins: { [ALLOWED]: true, [NOISY]: true },
      hooks: { SessionStart: [], PreToolUse: [] },
    }),
  );
  return { root, home };
}

const TITLE = "board-run-plugins-owner-chooses-what-card-runs-load";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const { root, home } = seedHome();
  tr.roots.push(root);
  const e = await setupP13(tr, { HOME: home });

  const sheet = await openBoardSettings(e.page, "advanced", { more: "agent-settings-more" });
  const section = sheet.getByTestId("board-run-plugins");
  await section.scrollIntoViewIfNeeded();
  await expect(section).toContainText("What board runs load", { timeout: UI_MS });
  await expect(section).toContainText("only the plugins ticked here");

  // Both installed plugins, once each, none ticked: being on in the owner's chats does not carry over.
  const tidy = section.getByTestId(`board-run-plugin-${ALLOWED}`);
  const loud = section.getByTestId(`board-run-plugin-${NOISY}`);
  await expect(tidy).toHaveCount(1, { timeout: UI_MS });
  await expect(loud).toHaveCount(1);
  await expect(tidy).not.toBeChecked();
  await expect(loud).not.toBeChecked();
  // `has` is matched inside each label: a locator from the page, not one chained from the sheet.
  const loudRow = section.locator("label").filter({ has: e.page.getByTestId(`board-run-plugin-${NOISY}`) });
  await expect(loudRow).toContainText("loud");
  await expect(loudRow).toContainText("has hooks");
  await expect(loudRow).toContainText("on in your threads");
  const tidyRow = section.locator("label").filter({ has: e.page.getByTestId(`board-run-plugin-${ALLOWED}`) });
  await expect(tidyRow).toContainText("tidy");
  await expect(tidyRow).not.toContainText("has hooks");

  // The owner's own hooks are named, and never run in board runs.
  await expect(section.getByTestId("board-run-user-hooks")).toHaveText("Your own hooks (PreToolUse, SessionStart) never run in board runs.");
  await screenshot(e.page, TITLE, "default-none");

  // Ticking one saves it for the project; the other stays out.
  await tidy.check();
  await expect(tidy).toBeChecked();
  await expect(loud).not.toBeChecked();
  await screenshot(e.page, TITLE, "one-allowed");

  // Opened again (read afresh from the server): the tick is kept. The save is in flight when
  // the sheet closes, so a reopen that read it before it landed is tried again.
  await expectAfterReopen(e.page, async (section) => {
    await expect(section.getByTestId(`board-run-plugin-${ALLOWED}`)).toBeChecked({ timeout: 2_000 });
    await expect(section.getByTestId(`board-run-plugin-${NOISY}`)).not.toBeChecked();
  });

  // Unticked again: board runs load no plugin.
  await sheet.getByTestId(`board-run-plugin-${ALLOWED}`).uncheck();
  await expectAfterReopen(e.page, async (section) => {
    await expect(section.getByTestId(`board-run-plugin-${ALLOWED}`)).not.toBeChecked({ timeout: 2_000 });
  });
});

/** Closes and reopens Agents › More, then runs `check` on the section, until it passes. */
async function expectAfterReopen(page: Page, check: (section: Locator) => Promise<void>): Promise<void> {
  await expect(async () => {
    await closeBoardSettings(page);
    const sheet = await openBoardSettings(page, "advanced", { more: "agent-settings-more" });
    const section = sheet.getByTestId("board-run-plugins");
    await section.scrollIntoViewIfNeeded();
    await check(section);
  }).toPass({ timeout: 20_000 });
}
