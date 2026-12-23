import { rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectCssInEveryTheme } from "./helpers/design-system";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { closeSettings, createAccount, openSettings, storedEvents } from "./helpers/phase9";
import { pickFromModelMenu } from "./helpers/live-ui";
import { p14 } from "./helpers/phase14";
import { addProject, FIXTURES_DIR, makeGitRepo, send } from "./helpers/project";

/*
 * The composer and appearance changes of 2026-12-02, on the real built app (scripted agent):
 *  - appearance-themes: Settings offers four themes; each one swaps the tokens at once (the
 *    body's background follows), and the choice survives a relaunch on the same profile.
 *  - composer-worktree-toggle-reads-on: turning the toggle on under the pointer changes how it
 *    looks (it used to differ from its hover only), and the first send makes a worktree chat.
 *  - composer-account-picker-add: the account picker is labelled and its "Add another account…" row
 *    opens Settings without changing the chosen account.
 *  - composer-unified-controls-row (UI v2): the controls sit under the box; the project chip moves
 *    a draft to another project keeping its text; the agent and model pill's nested menu.
 *  - composer-model-versions: the model picker lists the pinned versions and the aliases, and a
 *    pinned version reaches the stored thread.
 */

const { screenshot, evidence, record, writeReport } = p14;

const CONNECT_MS = 20_000;
const UI_MS = 10_000;
const TURN_MS = 30_000;

const THEMES = [
  { id: "graphite", label: "Graphite", bg: "rgb(13, 13, 13)" },
  { id: "onyx", label: "Onyx", bg: "rgb(0, 0, 0)" },
  { id: "charcoal", label: "Charcoal", bg: "rgb(30, 30, 30)" },
  { id: "stone", label: "Stone", bg: "rgb(21, 20, 19)" },
  { id: "midnight", label: "Midnight", bg: "rgb(11, 14, 20)" },
  { id: "ember", label: "Ember", bg: "rgb(17, 14, 12)" },
  { id: "forest", label: "Forest", bg: "rgb(11, 16, 14)" },
  { id: "daylight", label: "Daylight", bg: "rgb(255, 255, 255)" },
  { id: "mist", label: "Mist", bg: "rgb(248, 249, 251)" },
  { id: "sage", label: "Sage", bg: "rgb(248, 250, 248)" },
] as const;

const MODEL_LABELS = [
  "Default",
  "Fable 5.2",
  "Opus 5.6",
  "Opus 5.5",
  "Sonnet 5.5",
  "Haiku 5.5",
  "Opus (latest)",
  "Sonnet (latest)",
  "Haiku (latest)",
];

let apps: Launched[] = [];
let roots: string[] = [];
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
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});
test.afterAll(() => writeReport());

const launch = async (dataDir?: string): Promise<Launched> => {
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR },
    dataDir === undefined ? {} : { dataDir },
  );
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  return launched;
};

/** A launched app with one git project and its draft open. */
const withDraft = async (): Promise<{ launched: Launched; page: Page; draft: Locator }> => {
  const launched = await launch();
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  await addProject(launched, repo);
  const draft = launched.page.locator('[data-panel-kind="draft"]').first();
  await expect(draft.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return { launched, page: launched.page, draft };
};

const rootTheme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme ?? "");
const bodyBg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const dbAll = <T>(dataDir: string, sql: string): T[] => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
};

test("appearance-themes", async () => {
  test.setTimeout(120_000);
  const t = "appearance-themes";
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const first = await launch(dataDir);
  const { page } = first;
  // A fresh profile starts on the default theme.
  expect(await rootTheme(page)).toBe("graphite");
  expect(await bodyBg(page)).toBe(THEMES[0].bg);
  await openSettings(page, "appearance");
  const section = page.getByTestId("settings-appearance");
  await expect(section).toBeVisible({ timeout: UI_MS });
  const radios = section.getByRole("radio");
  await expect(radios).toHaveCount(THEMES.length);
  await expect(section.getByTestId("theme-option-graphite")).toHaveAttribute("aria-checked", "true");
  const seen: Record<string, string> = {};
  for (const theme of [...THEMES.slice(1), THEMES[0], THEMES.find((x) => x.id === "ember")!]) {
    await section.getByTestId(`theme-option-${theme.id}`).click();
    await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe(theme.id);
    await expect.poll(() => bodyBg(page), { timeout: UI_MS }).toBe(theme.bg);
    await expect(section.getByTestId(`theme-option-${theme.id}`)).toHaveAttribute("aria-checked", "true");
    await expect(section.locator('[role="radio"][aria-checked="true"]')).toHaveCount(1);
    seen[theme.id] = await bodyBg(page);
    await screenshot(page, t, theme.id);
  }
  // Keyboard, as a radio group: one tab stop (the checked card), arrows move the choice and wrap.
  await expect(section.locator('[role="radio"][tabindex="0"]')).toHaveCount(1);
  await expect(section.getByTestId("theme-option-ember")).toHaveAttribute("tabindex", "0");
  await section.getByTestId("theme-option-ember").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("forest");
  await expect(section.getByTestId("theme-option-forest")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("daylight");
  // A light theme sets the light scheme (color-scheme, `dark:`, code and diff colours).
  expect(await page.evaluate(() => document.documentElement.dataset.scheme)).toBe("light");
  await page.keyboard.press("Home");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("graphite");
  expect(await page.evaluate(() => document.documentElement.dataset.scheme)).toBe("dark");
  await page.keyboard.press("End");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("sage");
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("graphite");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("sage");
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i += 1) await page.keyboard.press("ArrowRight");
  await expect.poll(() => rootTheme(page), { timeout: UI_MS }).toBe("ember");
  await expect(section.getByTestId("theme-option-ember")).toBeFocused();
  // Ember was picked last: a relaunch on the same profile opens in it.
  await first.app.close();
  const again = await launch(dataDir);
  expect(await rootTheme(again.page)).toBe("ember");
  expect(await bodyBg(again.page)).toBe("rgb(17, 14, 12)");
  await screenshot(again.page, t, "relaunched-ember");
  evidence(t, { themes: THEMES.map((x) => x.id), bodyBackgrounds: seen, persistedAfterRelaunch: "ember" });
});

/*
 * Settings → Appearance → Font / Code font: the defaults are the bundled Inter and JetBrains Mono
 * (UI v3), every offered face is installed (it draws text at a different width from the system
 * font, so the stack does not just fall back), a choice applies at once to the body and to
 * `font-mono`, and it holds across a relaunch.
 */
const UI_FONT_IDS = ["inter", "system", "rounded", "avenir", "helvetica", "serif"] as const;
const CODE_FONT_IDS = ["jetbrains", "menlo", "monaco", "andale", "courier"] as const;
const SYSTEM_STACK = `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`;
const SAMPLE = "Aftermath renders this sample line 0123456789";
/** A matcher for a stack's leading family, as `getComputedStyle` prints it. */
const firstFamily = (stack: string): RegExp =>
  new RegExp(`^${stack.split(",")[0]!.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);

test("appearance-fonts", async () => {
  test.setTimeout(120_000);
  const t = "appearance-fonts";
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const first = await launch(dataDir);
  const { page } = first;
  const rootVar = (name: string) =>
    page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  /** The width the sample takes in `family` (a CSS font-family list), measured on a canvas. */
  const widthIn = (family: string) =>
    page.evaluate(
      async ([f, s]) => {
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.font = `20px ${f}`;
        // A canvas draws a bundled face only once it is loaded.
        await document.fonts.load(ctx.font, s);
        return ctx.measureText(s).width;
      },
      [family, SAMPLE] as const,
    );

  await openSettings(page, "appearance");
  const section = page.getByTestId("settings-appearance");
  await expect(section).toBeVisible({ timeout: UI_MS });
  expect(await page.evaluate(() => document.documentElement.dataset.fontUi)).toBe("inter");
  expect(await page.evaluate(() => document.documentElement.dataset.fontCode)).toBe("jetbrains");
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/^Inter,/);
  // UI v2 audit detail pass (SettingsModal.dc.html): the font selects are 30 high, padded 10, 12 px.
  await expectCssInEveryTheme(
    page,
    ["font-ui", "font-code"].flatMap((id) => {
      const select = section.getByTestId(id);
      return [
        [select, "height", "30px"],
        [select, "padding-left", "10px"],
        [select, "font-size", "12px"],
      ] as const;
    }),
  );
  const systemWidth = await widthIn(SYSTEM_STACK);
  const interWidth = await widthIn(await rootVar("--font-ui"));
  // The bundled Inter loads: it does not draw like the system font it would fall back to.
  expect(interWidth, "inter falls back to the system font").not.toBeCloseTo(systemWidth, 1);
  const widths: Record<string, number> = { inter: interWidth };

  for (const id of UI_FONT_IDS.slice(1)) {
    await section.getByTestId("font-ui").click();
    await page.getByTestId(`font-ui-${id}`).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fontUi)).toBe(id);
    const stack = await rootVar("--font-ui");
    // The body leads with the chosen face (the browser normalises the rest of the list).
    expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(firstFamily(stack));
    widths[id] = await widthIn(stack);
    expect(widths[id], `${id} draws like Inter`).not.toBeCloseTo(interWidth, 1);
    if (id !== "system") {
      // Installed: it draws neither like the system font nor like the rest of its own stack (the
      // faces it would fall back to), so the label names the face actually used.
      expect(widths[id], `${id} falls back to the system font`).not.toBeCloseTo(systemWidth, 1);
      const fallback = stack.split(",").slice(1).join(",");
      expect(widths[id], `${id} falls back to ${fallback}`).not.toBeCloseTo(await widthIn(fallback), 1);
    }
    await screenshot(page, t, `ui-${id}`);
  }

  /** A digest of the sample drawn in `family`: equal digests mean the same face was used. */
  const pixelsIn = (family: string) =>
    page.evaluate(
      async ([f, s]) => {
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        ctx.canvas.width = 900;
        ctx.canvas.height = 40;
        ctx.font = `24px ${f}`;
        await document.fonts.load(ctx.font, s);
        ctx.fillText(s, 4, 30);
        const data = ctx.getImageData(0, 0, 900, 40).data;
        let hash = 0;
        for (let i = 3; i < data.length; i += 4) hash = (hash * 31 + data[i]!) | 0;
        return hash;
      },
      [family, SAMPLE] as const,
    );
  const monoWidth = await widthIn(await rootVar("--font-code"));
  const monoPixels = await pixelsIn(await rootVar("--font-code"));
  const codeWidths: Record<string, number> = { jetbrains: monoWidth };
  // The bundled JetBrains Mono loads: it does not draw like Menlo, the mono it would fall back to.
  expect(monoPixels, "jetbrains draws exactly like Menlo").not.toBe(await pixelsIn("Menlo, monospace"));
  for (const id of CODE_FONT_IDS.slice(1)) {
    await section.getByTestId("font-code").click();
    await page.getByTestId(`font-code-${id}`).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fontCode)).toBe(id);
    const stack = await rootVar("--font-code");
    // `font-mono` reads the code font.
    const mono = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "font-mono";
      document.body.append(probe);
      const family = getComputedStyle(probe).fontFamily;
      probe.remove();
      return family;
    });
    expect(mono).toMatch(firstFamily(stack));
    // Monospaced faces share an advance width: compare the drawn pixels instead.
    expect(await pixelsIn(stack), `${id} draws exactly like JetBrains Mono`).not.toBe(monoPixels);
    codeWidths[id] = await widthIn(stack);
  }

  // Avenir Next and Courier New were picked last of each: a relaunch opens in them.
  await section.getByTestId("font-ui").click();
  await page.getByTestId("font-ui-avenir").click();
  await first.app.close();
  const again = await launch(dataDir);
  expect(await again.page.evaluate(() => document.documentElement.dataset.fontUi)).toBe("avenir");
  expect(await again.page.evaluate(() => document.documentElement.dataset.fontCode)).toBe("courier");
  await screenshot(again.page, t, "relaunched-avenir");
  evidence(t, { uiWidths: widths, codeWidths, persisted: { ui: "avenir", code: "courier" } });
});

test("composer-worktree-toggle-reads-on", async () => {
  test.setTimeout(120_000);
  const t = "composer-worktree-toggle-reads-on";
  const { launched, page, draft } = await withDraft();
  const toggle = draft.getByTestId("composer-worktree-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  // Read once the button's colour transition (--motion-fast) has finished, never mid-way.
  const look = () =>
    toggle.evaluate(async (el) => {
      // A style read first, so a transition the last state change starts is already running.
      void getComputedStyle(el).color;
      await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, color: s.color, shadow: s.boxShadow, icons: el.querySelectorAll("svg").length };
    });
  const restOff = await look();
  await toggle.hover();
  const hoverOff = await look();
  await screenshot(page, t, "off-hovered");
  // Clicked and still under the pointer: the case that used to look unchanged.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  const hoverOn = await look();
  await screenshot(page, t, "on-hovered");
  await page.mouse.move(2, 2);
  const restOn = await look();
  await screenshot(page, t, "on");
  expect(hoverOn.bg, "on and hovered differs from off and hovered").not.toBe(hoverOff.bg);
  expect(hoverOn.color).not.toBe(hoverOff.color);
  expect(restOn.color).not.toBe(restOff.color);
  // Compared with the off state: `shadow-none` never computes to "none" (Tailwind 4 layers).
  expect(restOn.shadow, "the on ring").not.toBe(restOff.shadow);
  expect(restOn.icons, "the branch icon and the check").toBe(2);
  expect(restOff.icons).toBe(1);
  // It still does its job: the first send makes a worktree chat.
  await draft.getByTestId("composer-input").fill("echo worktree on");
  await draft.getByTestId("composer-send").click();
  await expect(page.getByTestId("chat-worktree-badge").first()).toBeVisible({ timeout: TURN_MS });
  const rows = dbAll<{ id: string }>(launched.dataDir, "SELECT id FROM threads");
  expect(rows).toHaveLength(1);
  await screenshot(page, t, "worktree-chat");
  evidence(t, { restOff, hoverOff, hoverOn, restOn });
});

test("composer-account-picker-add", async () => {
  test.setTimeout(120_000);
  const t = "composer-account-picker-add";
  const { page, draft } = await withDraft();
  // A second, non-default account: were "Add another account…" ever taken as a choice, the draft would
  // fall back to the default account and the picker would stop showing it.
  const chosen = "Second";
  await createAccount(page, chosen, { shareSetup: false });
  const picker = draft.getByTestId("account-picker");
  await expect(picker).toBeVisible({ timeout: UI_MS });
  const defaultName = (await picker.textContent())?.trim() ?? "";
  expect(defaultName.length).toBeGreaterThan(0);
  expect(defaultName).not.toBe(chosen);
  // The picker is drawn as the account's avatar (its initials); the name is its text and tooltip.
  const avatar = picker.getByTestId("account-avatar");
  await expect(avatar).toBeVisible();
  const defaultInitials = await avatar.getAttribute("data-initials");
  await picker.click();
  await page.getByRole("option", { name: chosen, exact: true }).click();
  await expect(picker).toHaveText(chosen, { timeout: UI_MS });
  await expect(avatar).toHaveAttribute("data-initials", "S");
  expect(defaultInitials).not.toBe(null);
  await expect(picker).toHaveAttribute("title", `Account: ${chosen}`);
  await picker.click();
  const add = page.getByRole("option", { name: "Add another account…" });
  await expect(add).toBeVisible({ timeout: UI_MS });
  await expect(page.getByRole("option", { name: defaultName, exact: true })).toHaveCount(1);
  await screenshot(page, t, "open");
  await add.click();
  // Settings opens as a modal, on the Accounts tab.
  await expect(page.getByTestId("settings-panel")).toHaveAttribute("data-tab", "accounts", { timeout: UI_MS });
  await expect(page.getByTestId("settings-accounts")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, t, "settings");
  // Closed again, the non-default choice is unchanged.
  await closeSettings(page);
  await expect(draft.getByTestId("account-picker")).toHaveText(chosen, { timeout: UI_MS });
  evidence(t, { defaultAccount: defaultName, chosen, addOpensSettings: true });
});

test("composer-unified-controls-row", async () => {
  test.setTimeout(120_000);
  const t = "composer-unified-controls-row";
  const { launched, page } = await withDraft();
  const second = makeGitRepo();
  dirs.push(dirname(second));
  // The untouched draft moves to the second project.
  await addProject(launched, second);
  const panel = page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await expect(panel).toHaveAttribute("data-project-id", /.+/, { timeout: UI_MS });
  const before = (await panel.getAttribute("data-project-id"))!;
  // UI v3 (ComposerSlack): the controls sit in the message box's bottom row, under the field.
  const controls = panel.getByTestId("composer-controls");
  const frame = panel.locator(".am-composer-frame");
  const frameBox = (await frame.boundingBox())!;
  const rowBox = (await controls.boundingBox())!;
  const fieldBox = (await panel.getByTestId("composer-input").boundingBox())!;
  expect(rowBox.y, "the controls row is under the field").toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height - 1);
  expect(rowBox.y + rowBox.height, "the controls row is inside the box").toBeLessThanOrEqual(frameBox.y + frameBox.height + 1);
  const project = controls.getByTestId("composer-project");
  await expect(project).toContainText(basename(second));
  await panel.getByTestId("composer-input").fill("kept across projects");
  // The project chip moves the draft to another project, keeping what was typed.
  await project.click();
  const options = page.getByTestId("composer-project-option");
  await expect(options).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, t, "project-menu");
  await options.filter({ hasNotText: basename(second) }).click();
  await expect(panel).not.toHaveAttribute("data-project-id", before, { timeout: UI_MS });
  await expect(panel.getByTestId("composer-input")).toHaveValue("kept across projects");
  // AFT-650: the model chip lists the providers; hovering one shows its models beside it.
  await controls.getByTestId("agent-picker").click();
  await expect(page.getByTestId("agent-option")).not.toHaveCount(0, { timeout: UI_MS });
  const claudeRow = page.locator('[data-testid="agent-option"][data-agent="claude"]');
  await expect(claudeRow).toContainText("Claude");
  await claudeRow.hover();
  const modelMenu = page.locator('[data-testid="model-menu"][data-agent="claude"]');
  await expect(modelMenu).toBeVisible({ timeout: UI_MS });
  // The current model is the checked one.
  await expect(modelMenu.locator('[aria-checked="true"]')).toHaveAttribute("data-model", "default");
  await expect(modelMenu.getByRole("menuitemradio")).toHaveCount(MODEL_LABELS.length);
  await screenshot(page, t, "agent-model-menu");
  // Typing searches every provider's models.
  await page.getByTestId("model-search").fill("sonnet 5");
  const hit = page.getByTestId("model-search-result").filter({ hasText: /^Sonnet 5\.5/ });
  await expect(hit).toBeVisible({ timeout: UI_MS });
  await hit.click();
  await expect(controls.getByTestId("model-picker")).toHaveText("Sonnet 5.5");
  // Sent, the chat's project is fixed: no project chip, no Worktree. AFT-651: the model chip still
  // opens (a switch from the next turn).
  await panel.getByTestId("composer-send").click();
  const thread = page.locator('[data-testid="chat-panel"][data-thread-id]').first();
  await expect(thread.getByTestId("message-user")).toHaveCount(1, { timeout: TURN_MS });
  const threadControls = thread.getByTestId("composer-controls");
  await expect(threadControls.getByTestId("composer-project")).toHaveCount(0);
  await expect(threadControls.getByTestId("composer-worktree-toggle")).toHaveCount(0);
  await expect(threadControls.getByTestId("agent-picker")).toHaveAttribute("aria-haspopup", "menu");
  await expect(threadControls.getByTestId("model-picker")).toContainText("Sonnet 5.5");
  await screenshot(page, t, "thread");
  evidence(t, { projectMoved: true, model: "Sonnet 5.5" });
});

test("composer-model-versions", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-versions";
  const { launched, page, draft } = await withDraft();
  const picker = draft.getByTestId("model-picker");
  await expect(picker).toHaveText("Default");
  // AFT-650: the chip opens on the providers; Claude's models open beside its row.
  await picker.click();
  await page.locator('[data-testid="agent-option"][data-agent="claude"]').hover();
  const options = page.locator('[data-testid="model-menu"][data-agent="claude"]').getByRole("menuitemradio");
  await expect(options).toHaveCount(MODEL_LABELS.length, { timeout: UI_MS });
  expect((await options.allTextContents()).map((s) => s.trim())).toEqual(MODEL_LABELS);
  await screenshot(page, t, "open");
  await pickFromModelMenu(page, draft.getByTestId("agent-picker"), "claude", "Opus 5.5");
  await expect(picker).toHaveText("Opus 5.5");
  await send(page, "echo versions");
  await expect(page.getByTestId("message-user")).toHaveCount(1, { timeout: TURN_MS });
  await expect.poll(() => dbAll<{ model: string }>(launched.dataDir, "SELECT model FROM threads"), { timeout: UI_MS }).toEqual([
    { model: "claude-opus-5-5" },
  ]);
  // The thread's model chip shows the version's label.
  await expect(page.locator('[data-testid="chat-panel"][data-thread-id] [data-testid="model-picker"]').first()).toContainText("Opus 5.5", { timeout: UI_MS });
  await screenshot(page, t, "sent");
  evidence(t, { options: MODEL_LABELS, stored: "claude-opus-5-5" });
});

/*
 * AFT-642: the model chip is its own chip again: the provider's mark, the model, then the effort
 * (`[mark] Opus 5.5 · High ⌄`); the permission mode is a chip of its own beside it.
 */
const pickModel = async (page: Page, draft: Locator, label: string): Promise<void> => {
  await pickFromModelMenu(page, draft.getByTestId("agent-picker"), "claude", label);
};
const pickEffort = async (page: Page, effort: string): Promise<void> => {
  await page.locator(`[data-testid="effort-option"][data-effort="${effort}"]`).click();
  await page.keyboard.press("Escape");
};

test("composer-model-chip-shows-provider-model-effort", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-chip-shows-provider-model-effort";
  const { page, draft } = await withDraft();
  await pickModel(page, draft, "Opus 5.5");
  const chip = draft.getByTestId("agent-picker");
  await expect(chip.locator('[data-agent-mark="claude"]')).toBeVisible();
  await expect(chip.getByTestId("model-picker")).toHaveText("Opus 5.5");
  await expect(chip.getByTestId("effort-label")).toHaveText("High");
  await expect(chip).toHaveAttribute("aria-label", "Model: Claude Opus 5.5, effort High");
  // The mode is its own chip, outside the model chip.
  await expect(chip.getByTestId("permission-toggle")).toHaveCount(0);
  await expect(draft.getByTestId("permission-toggle")).toBeVisible();
  await screenshot(page, t, "chip");
  evidence(t, { chip: "Opus 5.5 · High" });
});

test("composer-effort-picked-reaches-the-agent", async () => {
  test.setTimeout(120_000);
  const t = "composer-effort-picked-reaches-the-agent";
  const { launched, page, draft } = await withDraft();
  await pickModel(page, draft, "Opus 5.5");
  await draft.getByTestId("agent-picker").click();
  await expect(page.getByTestId("effort-control")).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-testid="effort-option"][data-default="true"]')).toHaveAttribute("data-effort", "high");
  await screenshot(page, t, "menu");
  await pickEffort(page, "low");
  await expect(draft.getByTestId("effort-label")).toHaveText("Low");
  await send(page, "echo-options");
  await expect(page.getByTestId("message-assistant").first()).toContainText("OPTIONS", { timeout: TURN_MS });
  expect(dbAll<{ effort: string | null }>(launched.dataDir, "SELECT effort FROM threads")).toEqual([{ effort: "low" }]);
  // The options the Claude adapter handed the SDK's query() carry the effort.
  const [{ id }] = dbAll<{ id: string }>(launched.dataDir, "SELECT id FROM threads");
  const echoed = storedEvents(launched.dataDir, id!)
    .filter((ev) => ev.type === "text-delta")
    .map((ev) => String(ev.body.text ?? ""))
    .join("");
  expect(JSON.parse(echoed.slice(echoed.indexOf("OPTIONS ") + "OPTIONS ".length)).effort).toBe("low");
  await screenshot(page, t, "sent");
  evidence(t, { effort: "low" });
});

test("composer-effort-hidden-without-support", async () => {
  test.setTimeout(120_000);
  const t = "composer-effort-hidden-without-support";
  const { page, draft } = await withDraft();
  await pickModel(page, draft, "Haiku 5.5");
  await expect(draft.getByTestId("effort-label")).toHaveCount(0);
  await draft.getByTestId("agent-picker").click();
  await expect(page.getByTestId("agent-model-menu")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("effort-control")).toHaveCount(0);
  await screenshot(page, t, "no-effort");
  evidence(t, { model: "Haiku 5.5", effort: null });
});

test("composer-thread-effort-editable", async () => {
  test.setTimeout(120_000);
  const t = "composer-thread-effort-editable";
  const { launched, page, draft } = await withDraft();
  await pickModel(page, draft, "Opus 5.5");
  await send(page, "echo thread effort");
  const thread = page.locator('[data-testid="chat-panel"][data-thread-id]').first();
  await expect(thread.getByTestId("message-user")).toHaveCount(1, { timeout: TURN_MS });
  const controls = thread.getByTestId("composer-controls");
  await expect(controls.getByTestId("model-picker")).toHaveText("Opus 5.5");
  // The chip opens on an idle thread (AFT-651); its effort changes for the next turn.
  await expect(thread.getByTestId("message-assistant").last()).toHaveText("You said: echo thread effort", { timeout: TURN_MS });
  await expect(controls.getByTestId("agent-picker")).toHaveAttribute("aria-haspopup", "menu", { timeout: UI_MS });
  await controls.getByTestId("agent-picker").click();
  await pickEffort(page, "max");
  await expect(controls.getByTestId("effort-label")).toHaveText("Max");
  await expect.poll(() => dbAll<{ effort: string | null }>(launched.dataDir, "SELECT effort FROM threads"), { timeout: UI_MS }).toEqual([
    { effort: "max" },
  ]);
  await screenshot(page, t, "thread-effort");
  evidence(t, { effort: "max" });
});

test("composer-effort-remembered-for-new-drafts", async () => {
  test.setTimeout(120_000);
  const t = "composer-effort-remembered-for-new-drafts";
  const { page, draft } = await withDraft();
  await pickModel(page, draft, "Opus 5.5");
  await draft.getByTestId("agent-picker").click();
  await pickEffort(page, "medium");
  await send(page, "echo remembered");
  await expect(page.getByTestId("message-user")).toHaveCount(1, { timeout: TURN_MS });
  // A new chat's draft on the same model starts at the effort picked last for it.
  await page.reload();
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  await page.getByTestId("new-chat").first().click();
  const next = page.locator('[data-panel-kind="draft"]').first();
  await expect(next.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await pickModel(page, next, "Opus 5.5");
  await expect(next.getByTestId("effort-label")).toHaveText("Medium");
  await screenshot(page, t, "remembered");
  evidence(t, { effort: "medium" });
});

test("composer-model-chip-keyboard", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-chip-keyboard";
  const { page, draft } = await withDraft();
  await pickModel(page, draft, "Opus 5.5");
  await expect(page.getByTestId("agent-model-menu")).toHaveCount(0, { timeout: UI_MS });
  // The chip takes focus and Enter opens it.
  const chip = draft.getByTestId("agent-picker");
  await chip.focus();
  await expect(chip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("agent-model-menu")).toBeVisible({ timeout: UI_MS });
  // Tab reaches the Effort segments (AFT-650: the menu's rows rove with the arrows; Tab moves on).
  const current = page.locator('[data-testid="effort-option"][aria-checked="true"]');
  await expect(current).toHaveAttribute("data-effort", "high");
  await expect(page.locator('[data-testid="agent-option"][data-agent="claude"]')).toBeFocused({ timeout: UI_MS });
  await page.keyboard.press("Tab");
  await expect(current).toBeFocused();
  // The arrows move between the effort segments, choosing as they go: High → Extra high → High.
  await page.keyboard.press("ArrowRight");
  await expect(current).toHaveAttribute("data-effort", "xhigh");
  await expect(page.locator('[data-testid="effort-option"][data-effort="xhigh"]')).toBeFocused();
  await expect(chip.getByTestId("effort-label")).toHaveText("Extra high");
  await page.keyboard.press("ArrowLeft");
  await expect(current).toHaveAttribute("data-effort", "high");
  await page.keyboard.press("ArrowLeft");
  await expect(current).toHaveAttribute("data-effort", "medium");
  await screenshot(page, t, "keyboard");
  await page.keyboard.press("Escape");
  await expect(chip.getByTestId("effort-label")).toHaveText("Medium");
  await expect(chip).toHaveAttribute("aria-label", "Model: Claude Opus 5.5, effort Medium");
  evidence(t, { effort: "medium" });
});

/*
 * AFT-650: the model chip opens in two steps: a row per provider, and that provider's models in a
 * submenu beside it (on hover, focus or →). Typing searches every provider's models in one flat list.
 */
const agentRow = (page: Page, agent: string): Locator => page.locator(`[data-testid="agent-option"][data-agent="${agent}"]`);
const modelsOf = (page: Page, agent: string): Locator => page.locator(`[data-testid="model-menu"][data-agent="${agent}"]`);
/**
 * Moves the pointer onto a provider's row, as a hand does (in steps, to the row's left part), until
 * its models open. Radix keeps the open submenu while the pointer is inside the grace triangle
 * toward it (300 ms): a move that lands there opens nothing, so the next try moves again a little
 * further left, out of that triangle.
 */
const hoverProvider = async (page: Page, agent: string): Promise<void> => {
  const row = agentRow(page, agent);
  let attempt = 0;
  await expect(async () => {
    const box = (await row.boundingBox())!;
    await page.mouse.move(box.x + Math.max(4, 28 - attempt * 6), box.y + box.height / 2 + (attempt % 2 === 0 ? -3 : 3), { steps: 6 });
    attempt += 1;
    await expect(modelsOf(page, agent)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: UI_MS });
};

test("composer-model-chip-hover-shows-the-providers-models", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-chip-hover-shows-the-providers-models";
  const { page, draft } = await withDraft();
  await draft.getByTestId("agent-picker").click();
  await expect(page.getByTestId("agent-option")).toHaveCount(4, { timeout: UI_MS });
  await agentRow(page, "claude").hover();
  await expect(modelsOf(page, "claude").getByRole("menuitemradio")).toHaveCount(MODEL_LABELS.length, { timeout: UI_MS });
  await screenshot(page, t, "claude");
  // Hovering each other provider swaps the submenu: theirs opens, the one before closes.
  let previous = "claude";
  for (const agent of ["codex", "antigravity", "muse"]) {
    await hoverProvider(page, agent);
    await expect(modelsOf(page, agent).getByRole("menuitemradio").first()).toBeVisible();
    await expect(modelsOf(page, previous)).toHaveCount(0);
    await screenshot(page, t, agent);
    previous = agent;
  }
  evidence(t, { swapped: "claude → codex → antigravity → muse" });
});

test("composer-model-chip-keyboard-picks-another-provider", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-chip-keyboard-picks-another-provider";
  const { page, draft } = await withDraft();
  const chip = draft.getByTestId("agent-picker");
  await chip.focus();
  await page.keyboard.press("Enter");
  await expect(agentRow(page, "claude")).toBeFocused({ timeout: UI_MS });
  await page.keyboard.press("ArrowDown");
  await expect(agentRow(page, "codex")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(modelsOf(page, "codex").getByRole("menuitemradio").first()).toBeFocused({ timeout: UI_MS });
  await page.keyboard.press("Enter");
  await expect(chip).toHaveAttribute("title", /^Codex · /, { timeout: UI_MS });
  await screenshot(page, t, "picked");
  evidence(t, { picked: "codex" });
});

test("composer-model-search-lists-every-providers-models-flat", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-search-lists-every-providers-models-flat";
  const { page, draft } = await withDraft();
  await draft.getByTestId("agent-picker").click();
  await page.getByTestId("model-search").fill("son");
  const results = page.getByTestId("model-search-result");
  await expect(results).toHaveText(["Sonnet 5.5", "Sonnet (latest)"], { timeout: UI_MS });
  // Each result carries its provider's mark; the provider rows are gone.
  await expect(results.first().locator('[data-agent-mark="claude"]')).toBeVisible();
  await expect(page.getByTestId("agent-option")).toHaveCount(0);
  await screenshot(page, t, "search");
  await results.first().click();
  await expect(draft.getByTestId("model-picker")).toHaveText("Sonnet 5.5");
  evidence(t, { query: "son" });
});

test("composer-model-menu-keyboard-reaches-effort-and-edits-search", async () => {
  test.setTimeout(120_000);
  const t = "composer-model-menu-keyboard-reaches-effort-and-edits-search";
  const { page, draft } = await withDraft();
  const chip = draft.getByTestId("agent-picker");
  await chip.focus();
  await page.keyboard.press("Enter");
  await expect(agentRow(page, "claude")).toBeFocused({ timeout: UI_MS });
  // ↓ through the provider rows, then on into the Effort segments.
  // One press at a time: Radix moves the focus a tick after the key, as a hand's next press comes.
  for (const agent of ["codex", "antigravity", "muse"]) {
    await page.keyboard.press("ArrowDown");
    await expect(agentRow(page, agent)).toBeFocused();
  }
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[data-testid="effort-option"][aria-checked="true"]')).toBeFocused();
  // Shift+Tab goes back to the rows (the current provider's), then to the search field.
  await page.keyboard.press("Shift+Tab");
  await expect(agentRow(page, "claude")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("model-search")).toBeFocused();
  // Typed, then a result hovered (focus leaves the field): Backspace still edits the search.
  await page.keyboard.type("son");
  await page.getByTestId("model-search-result").first().hover();
  await expect(page.getByTestId("model-search")).not.toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("model-search")).toHaveValue("so");
  await expect(page.getByTestId("model-search")).toBeFocused();
  await screenshot(page, t, "search-edited");
  evidence(t, { effortByKeyboard: true, backspace: "son → so" });
});

/*
 * UI v2 audit follow-up (2026-12-14, §2): a Mermaid diagram already on screen redraws in the new
 * theme's colours when `<html data-theme>` changes, without remounting. It used to keep the old
 * theme's SVG (a graphite node on a daylight page) until the message remounted.
 */
test("mermaid-redraws-on-theme-change", async () => {
  test.setTimeout(120_000);
  const t = "mermaid-redraws-on-theme-change";
  const { page } = await withDraft();
  await send(page, "mermaid-theme");
  const reply = page.getByTestId("message-assistant").last();
  await expect(reply).toContainText("Diagram done.", { timeout: TURN_MS });
  const block = reply.locator('[data-testid="md-mermaid"][data-state="rendered"]');
  // The diagram's own SVG (the copy button holds an icon SVG too).
  const diagram = block.locator(".am-mermaid-svg > svg");
  await expect(diagram).toBeVisible({ timeout: TURN_MS });
  // A node's fill, and the live theme's --surface-2 (Mermaid's primaryColor), as computed colours.
  const nodeFill = () => diagram.locator(".node :is(rect, path, polygon)").first().evaluate((el) => getComputedStyle(el).fill);
  const surface2 = () =>
    page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.color = "var(--surface-2)";
      document.body.append(probe);
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    });
  expect(await rootTheme(page)).toBe("graphite");
  const before = await nodeFill();
  expect(before).toBe(await surface2());
  // Marks this mount: a remount would drop it.
  await block.evaluate((el) => el.setAttribute("data-e2e-mount", "first"));
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "daylight";
    document.documentElement.dataset.scheme = "light";
  });
  const after = await surface2();
  expect(after).not.toBe(before);
  await expect.poll(nodeFill, { timeout: UI_MS }).toBe(after);
  await expect(reply.locator('[data-testid="md-mermaid"][data-e2e-mount="first"]')).toHaveCount(1);
  await screenshot(page, t, "daylight");
  evidence(t, { before, after, remounted: false });
});

/*
 * UI v2 audit follow-up (2026-12-14, §3 Chat, Composer.dc.html): the composer's spacing, read from
 * the computed styles of the draft's composer (it carries the hide button).
 *  - the input pads 16 44 8 16 (44 on the right keeps text clear of the hide button; roomier
 *    2026-12-19), 84 tall at least;
 *  - the footer (the controls row) pads 4 12 12;
 *  - the hide button sits 6 px in from the input's top and right edges.
 */
test("composer-spacing-ui-v2", async () => {
  test.setTimeout(120_000);
  const t = "composer-spacing-ui-v2";
  const { page, draft } = await withDraft();
  const composer = draft.getByTestId("composer");
  const input = draft.getByTestId("composer-input");
  const hide = draft.getByTestId("composer-hide");
  await expect(input).toBeVisible({ timeout: UI_MS });
  await expect(hide).toBeVisible();
  const pads = (el: Element) => {
    const s = getComputedStyle(el);
    return [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].join(" ");
  };
  // UI v3 (ComposerSlack), roomier (2026-12-19): 16 16 8 (44 beside the hide button), three lines (84 px) tall.
  expect(await input.evaluate(pads)).toBe("16px 44px 8px 16px");
  expect(await input.evaluate((el) => getComputedStyle(el).minHeight)).toBe("84px");
  const footer = composer.locator('[data-slot="input-group-addon"][data-align="block-end"]').first();
  await expect(footer).toBeVisible();
  expect(await footer.evaluate(pads)).toBe("4px 12px 12px 12px");
  // The hide button: 6 px from the input's top right corner (1 px slack for subpixel rounding).
  const box = await input.boundingBox();
  const at = await hide.boundingBox();
  expect(box).not.toBeNull();
  expect(at).not.toBeNull();
  const top = at!.y - box!.y;
  const right = box!.x + box!.width - (at!.x + at!.width);
  expect(Math.abs(top - 6)).toBeLessThanOrEqual(1);
  expect(Math.abs(right - 6)).toBeLessThanOrEqual(1);
  await screenshot(page, t, "draft");
  evidence(t, { inputPadding: "16 44 8 16", minHeight: 84, footerPadding: "4 12 12", hideOffset: { top, right } });
});
