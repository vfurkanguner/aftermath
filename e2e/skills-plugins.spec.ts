import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect } from "@playwright/test";
import { type Launched, launchApp, makeScratchHome, removeTempRoot } from "./helpers/launch";
import { addProject, FIXTURES_DIR, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Skills and Plugins (UI v2, Goal 7). The
 * rail's Skills opens one dock panel with every skill the agent can load: the project's
 * .claude/skills, Personal (~/.claude/skills) and the enabled plugins'; All / Project / Personal,
 * search, a switch that writes a `Skill(<name>)` deny rule to ~/.claude/settings.json, and New
 * skill, which writes a SKILL.md. The rail's Plugins lists the installed plugins (switch:
 * `enabledPlugins`) and the marketplace's others under Discover. Runs on a scratch HOME.
 *
 * How this can fail: the rail buttons stay disabled or open nothing; a skill source is missed;
 * the switch does not reach settings.json (or drops its other keys); New skill writes nothing.
 */

const { screenshot, record, writeReport } = createReporter("skills-plugins");

const UI_MS = 10_000;

let apps: Launched[] = [];
let roots: string[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const root of roots) removeTempRoot(root);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    roots = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

const PALETTE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#e5484d"/></svg>';

/** A scratch HOME whose ~/.claude holds a personal skill, two installed plugins and a marketplace. */
function seedHome(): { root: string; home: string; config: string } {
  const { root, home } = makeScratchHome();
  const config = join(home, ".claude");
  put(join(config, "skills", "release-notes", "SKILL.md"), skillMd("release-notes", "Write release notes from merged cards"));
  const kit = join(config, "plugins", "cache", "team", "design-kit", "1.0.0");
  put(join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "design-kit", description: "Theme tokens and component rules", author: { name: "Your team" } }));
  put(join(kit, "skills", "design-tokens", "SKILL.md"), skillMd("design-tokens", "Keep UI changes on the theme tokens"));
  put(join(kit, "commands", "tokens.md"), "# tokens\n");
  const github = join(config, "plugins", "cache", "team", "github", "1.0.0");
  put(join(github, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "github", description: "Pull requests and checks" }));
  put(join(github, ".mcp.json"), "{}\n");
  put(
    join(config, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "design-kit@team": [{ scope: "user", installPath: kit }],
        "github@team": [{ scope: "user", installPath: github }],
      },
    }),
  );
  const market = join(config, "plugins", "marketplaces", "team");
  put(
    join(market, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "team",
      owner: { name: "Team" },
      plugins: [
        { name: "linear", description: "Turn issues into board cards", category: "productivity" },
        // A plugin that declares its own icon: an SVG file inside its folder in the marketplace.
        { name: "palette", description: "Colour schemes", category: "design", source: "./plugins/palette", icon: "./assets/icon.svg" },
      ],
    }),
  );
  put(join(market, "plugins", "palette", "assets", "icon.svg"), PALETTE_SVG);
  put(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({ team: { installLocation: market } }));
  put(join(config, "settings.json"), JSON.stringify({ model: "opus", enabledPlugins: { "design-kit@team": true, "github@team": false } }));
  return { root, home, config };
}

const settings = (config: string) => JSON.parse(readFileSync(join(config, "settings.json"), "utf8")) as Record<string, unknown>;

test("skills-panel-list-filter-switch-new", async () => {
  test.setTimeout(90_000);
  const { root, home, config } = seedHome();
  roots.push(root);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  put(join(repo, ".claude", "skills", "code-review", "SKILL.md"), skillMd("code-review", "Review the diff for bugs"));

  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, { home });
  apps.push(launched);
  const { page } = launched;
  await addProject(launched, repo);
  // P8c: a chat whose agent loads the code-review skill (a `Skill` tool call) counts one use.
  await send(page, "skill-use");
  await expect(page.getByText("Reviewed with the skill.")).toBeVisible({ timeout: UI_MS });

  await page.getByTestId("sidebar-skills").click();
  const panel = page.getByTestId("skills-panel");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-kind="skills"]').first()).toBeVisible();
  // UI v3 (SkillsSlack): the page title is the 16 px page head's title.
  await expect(panel.getByRole("heading", { level: 2, name: "Skills" })).toHaveCSS("font-size", "16px");

  // Project, Personal, then the enabled plugin's skill (named plugin:skill).
  const rows = panel.getByTestId("skills-row");
  await expect(rows).toHaveCount(3, { timeout: UI_MS });
  await expect(rows.nth(0)).toHaveAttribute("data-name", "code-review");
  await expect(rows.nth(1)).toHaveAttribute("data-name", "release-notes");
  await expect(rows.nth(2)).toHaveAttribute("data-name", "design-kit:design-tokens");
  await expect(rows.nth(2)).toContainText("From design-kit");
  // P8c (SkillsSlack): each row's uses over the last 30 days.
  await expect(rows.nth(0).getByTestId("skills-uses")).toHaveText("1 use");
  await expect(rows.nth(1).getByTestId("skills-uses")).toHaveText("Not used yet");
  // UI v3 (SkillsSlack): the row's name/description stack is 3 apart; the source chip is
  // padded 7 with a 6 radius; New skill is 28 high, radius 8, 12 px, padded 12.
  await expect(rows.first().getByTestId("skills-row-text")).toHaveCSS("row-gap", "3px");
  const source = rows.first().getByTestId("skills-source");
  await expect(source).toHaveCSS("padding-left", "7px");
  await expect(source).toHaveCSS("border-top-left-radius", "6px");
  const newSkill = panel.getByTestId("skills-new");
  await expect(newSkill).toHaveCSS("height", "28px");
  await expect(newSkill).toHaveCSS("border-top-left-radius", "8px");
  await expect(newSkill).toHaveCSS("font-size", "12px");
  await expect(newSkill).toHaveCSS("padding-left", "12px");
  await screenshot(page, "skills-panel-list-filter-switch-new", "list");

  // The filter and the search narrow the list.
  await panel.getByTestId("skills-filter-personal").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-name", "release-notes");
  await panel.getByTestId("skills-filter-all").click();
  await panel.getByTestId("skills-search").fill("diff");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-name", "code-review");
  await panel.getByTestId("skills-search").fill("");

  // The switch writes the deny rule and keeps settings.json's other keys.
  const review = panel.locator('[data-testid="skills-row"][data-name="code-review"]');
  await review.getByTestId("skills-switch").click();
  await expect(review.getByTestId("skills-switch")).toHaveAttribute("aria-checked", "false");
  await expect.poll(() => settings(config)["permissions"], { timeout: UI_MS }).toEqual({ deny: ["Skill(code-review)"] });
  expect(settings(config)["model"]).toBe("opus");
  await review.getByTestId("skills-switch").click();
  await expect.poll(() => settings(config)["permissions"], { timeout: UI_MS }).toEqual({ deny: [] });

  // New skill writes a Personal SKILL.md and lists it.
  await panel.getByTestId("skills-new").click();
  const dialog = page.getByTestId("skills-new-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("skills-new-name").fill("migration-check");
  await dialog.getByTestId("skills-new-description").fill("Check database migrations for gaps");
  await dialog.getByTestId("skills-new-create").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.locator('[data-testid="skills-row"][data-name="migration-check"]')).toBeVisible({ timeout: UI_MS });
  expect(readFileSync(join(config, "skills", "migration-check", "SKILL.md"), "utf8")).toContain('description: "Check database migrations for gaps"');
});

test("plugins-panel-installed-switch-discover", async () => {
  test.setTimeout(90_000);
  const { root, home, config } = seedHome();
  roots.push(root);

  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, { home });
  apps.push(launched);
  const { page } = launched;

  await page.getByTestId("sidebar-skills").click();
  await page.getByTestId("skills-page-plugins").click();
  const panel = page.getByTestId("plugins-panel");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-kind="plugins"]').first()).toBeVisible();
  await expect(panel.getByTestId("plugins-view-installed")).toHaveText("Installed · 2", { timeout: UI_MS });

  // Installed: each with what it adds; Discover suggests the marketplace's other plugin.
  const installed = panel.getByTestId("plugins-installed").getByTestId("plugins-card");
  await expect(installed).toHaveCount(2);
  const kit = panel.locator('[data-key="design-kit@team"]');
  await expect(kit).toContainText("1 command");
  await expect(kit).toContainText("design-tokens skill");
  await expect(panel.locator('[data-key="github@team"]')).toContainText("MCP server");
  await expect(panel.getByTestId("plugins-discover").getByTestId("plugins-card")).toHaveCount(2);
  await expect(panel.locator('[data-key="linear@team"]')).toContainText("Turn issues into board cards");
  // UI v2 audit: each plugin draws its brand's real logo from the shared set; a plugin of no
  // known brand draws the one neutral fallback. No letter tiles, no Phosphor stand-ins.
  await expect(panel.locator('[data-key="github@team"] [data-brand-logo="github"]')).toBeVisible();
  await expect(panel.locator('[data-key="linear@team"] [data-brand-logo="linear"]')).toBeVisible();
  await expect(kit.locator('[data-brand-logo="plugin"]')).toBeVisible();
  await expect(panel.locator('[data-icon="github"]')).toHaveCount(0);
  // A plugin's own icon (from its manifest or marketplace entry) is drawn before any brand logo.
  const paletteIcon = panel.locator('[data-key="palette@team"] img[data-brand-logo="plugin-icon"]');
  await expect(paletteIcon).toBeVisible();
  await expect(paletteIcon).toHaveAttribute("src", `data:image/svg+xml;base64,${Buffer.from(PALETTE_SVG).toString("base64")}`);
  await expect.poll(() => paletteIcon.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  // UI v3 (PluginsSlack): the page head's 16/22 title, as on Usage and Scheduled.
  const title = panel.getByRole("heading", { level: 2, name: "Plugins" });
  await expect(title).toHaveCSS("font-size", "16px");
  await expect(title).toHaveCSS("line-height", "22px");
  // UI v3 (PluginsSlack): name over author 1 apart; tag chips padded 7 with a 6 radius;
  // Install 28 high, padded 10, its icon 6 from the label.
  await expect(kit.getByTestId("plugins-card-names")).toHaveCSS("row-gap", "1px");
  const chip = kit.getByTestId("plugins-chip").first();
  await expect(chip).toHaveCSS("padding-left", "7px");
  await expect(chip).toHaveCSS("border-top-left-radius", "6px");
  const install = panel.locator('[data-key="linear@team"]').getByTestId("plugins-install");
  await expect(install).toHaveCSS("height", "28px");
  await expect(install).toHaveCSS("padding-left", "10px");
  await expect(install).toHaveCSS("column-gap", "6px");
  await screenshot(page, "plugins-panel-installed-switch-discover", "installed");

  // The switch sets enabledPlugins and keeps the other keys.
  const github = panel.locator('[data-key="github@team"]');
  await github.getByTestId("plugins-switch").click();
  await expect(github.getByTestId("plugins-switch")).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() => settings(config)["enabledPlugins"], { timeout: UI_MS })
    .toEqual({ "design-kit@team": true, "github@team": true });
  expect(settings(config)["model"]).toBe("opus");

  // Discover: every plugin not installed, with a search.
  await panel.getByTestId("plugins-view-discover").click();
  await expect(panel.getByTestId("plugins-search")).toBeVisible();
  await panel.getByTestId("plugins-search").fill("productivity");
  await expect(panel.getByTestId("plugins-card")).toHaveCount(1);
  await panel.getByTestId("plugins-search").fill("zzz");
  await expect(panel.getByTestId("plugins-discover-empty")).toBeVisible();
});

/*
 * Every icon is inlined into the one plugins list, so the server caps each icon at 64 KB and all of
 * one list's icons at 2 MB (installed plugins first, then the marketplaces in order); the rest draw
 * the neutral fallback. How this can fail: a marketplace of many big icons makes the list huge (the
 * panel hangs or loses icons it should keep), an installed plugin loses its icon to the marketplace,
 * or an icon over the cap is drawn.
 */
test("plugins-panel-icon-budget", async () => {
  test.setTimeout(90_000);
  const { root, home, config } = seedHome();
  roots.push(root);
  // The installed design-kit declares its own small icon.
  const kit = join(config, "plugins", "cache", "team", "design-kit", "1.0.0");
  const KIT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#3e63dd"/></svg>';
  put(join(kit, "icon.svg"), KIT_SVG);
  put(join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "design-kit", description: "Theme tokens and component rules", icon: "icon.svg" }));
  // A second marketplace: one icon over the 64 KB cap, then 40 just under it (about 4.6 MB as data URLs).
  const bulk = join(root, "bulk-market");
  const svg = (fill: string, pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="${fill}"/><!--${"x".repeat(pad)}--></svg>`;
  const entries: Array<Record<string, string>> = [];
  put(join(bulk, "icons", "oversize.svg"), svg("#30a46c", 70 * 1024));
  entries.push({ name: "oversize", description: "Icon too big", icon: "icons/oversize.svg" });
  for (let i = 0; i < 40; i++) {
    const name = `swatch-${String(i).padStart(2, "0")}`;
    put(join(bulk, "icons", `${name}.svg`), svg("#e5484d", 60 * 1024));
    entries.push({ name, description: `Swatch ${i}`, icon: `icons/${name}.svg` });
  }
  put(join(bulk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "bulk", plugins: entries }));
  put(
    join(config, "plugins", "known_marketplaces.json"),
    JSON.stringify({ team: { installLocation: join(config, "plugins", "marketplaces", "team") }, bulk: { installLocation: bulk } }),
  );

  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR }, { home });
  apps.push(launched);
  const { page } = launched;

  await page.getByTestId("sidebar-skills").click();
  await page.getByTestId("skills-page-plugins").click();
  const panel = page.getByTestId("plugins-panel");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("plugins-view-installed")).toHaveText("Installed · 2", { timeout: UI_MS });

  // The installed plugin keeps its own icon, whatever the marketplaces hold.
  const kitIcon = panel.locator('[data-key="design-kit@team"] img[data-brand-logo="plugin-icon"]');
  await expect(kitIcon).toBeVisible();
  await expect(kitIcon).toHaveAttribute("src", `data:image/svg+xml;base64,${Buffer.from(KIT_SVG).toString("base64")}`);

  await panel.getByTestId("plugins-view-discover").click();
  const cards = panel.getByTestId("plugins-discover").getByTestId("plugins-card");
  // linear, palette, oversize and the 40 swatches: every plugin is still listed.
  await expect(cards).toHaveCount(43, { timeout: UI_MS });
  // The small icon of the first marketplace still shows.
  await expect(panel.locator('[data-key="palette@team"] img[data-brand-logo="plugin-icon"]')).toBeVisible();
  // An icon over the cap is not sent: the neutral fallback is drawn.
  const oversize = panel.locator('[data-key="oversize@bulk"]');
  await expect(oversize.locator('[data-brand-logo="plugin"]')).toBeVisible();
  await expect(oversize.locator('img[data-brand-logo="plugin-icon"]')).toHaveCount(0);
  // The first swatches get their icons; once the budget is used up the last ones fall back.
  const first = panel.locator('[data-key="swatch-00@bulk"] img[data-brand-logo="plugin-icon"]');
  await expect(first).toBeVisible();
  await expect.poll(() => first.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const last = panel.locator('[data-key="swatch-39@bulk"]');
  await expect(last.locator('[data-brand-logo="plugin"]')).toBeVisible();
  await expect(last.locator('img[data-brand-logo="plugin-icon"]')).toHaveCount(0);
  const drawn = panel.locator('img[data-brand-logo="plugin-icon"]');
  expect(await drawn.count()).toBeGreaterThan(3);
  expect(await drawn.count()).toBeLessThan(43);
  // All the icons of the list together stay within the 2 MB budget.
  const total = await drawn.evaluateAll((imgs) => imgs.reduce((n, img) => n + (img.getAttribute("src") ?? "").length, 0));
  expect(total).toBeLessThanOrEqual(2 * 1024 * 1024);
  await screenshot(page, "plugins-panel-icon-budget", "discover");
});

/*
 * P8c "Add from a repo": the page head's button takes a GitHub owner/repo (or git URL), the server
 * runs `claude plugin marketplace add <source>` (here the stand-in CLI, `AFTERMATH_TEST_ACCOUNT_CLI`),
 * and the marketplace's plugins show under Discover. How this can fail: a bad source reaches the
 * CLI, the CLI's error is lost, or the new marketplace's plugins do not show.
 */
test("plugins-panel-add-from-repo", async () => {
  test.setTimeout(90_000);
  const { root, home, config } = seedHome();
  roots.push(root);
  // The stand-in: checks its argv, fails for acme/missing, else adds the `kit` marketplace.
  const cli = join(root, "fake-claude-plugin.sh");
  writeFileSync(
    cli,
    [
      "#!/bin/sh",
      '[ "$1 $2 $3" = "plugin marketplace add" ] || { echo "unexpected argv: $*" >&2; exit 2; }',
      'case "$4" in acme/missing) echo "Error: repository not found: $4" >&2; exit 1;; esac',
      'cfg="$HOME/.claude/plugins"; m="$cfg/marketplaces/kit"',
      'mkdir -p "$m/.claude-plugin"',
      `printf '%s' '{"name":"kit","owner":{"name":"Acme"},"plugins":[{"name":"figma","description":"Read frames and design tokens","category":"design"}]}' > "$m/.claude-plugin/marketplace.json"`,
      'known="$cfg/known_marketplaces.json"; body=$(cat "$known")',
      'printf \'%s\' "${body%\\}},\\"kit\\":{\\"installLocation\\":\\"$m\\"}}" > "$known"',
      'printf \'%s\\n\' "$4" > "$cfg/.added-source"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, AFTERMATH_TEST_ACCOUNT_CLI: cli }, { home });
  apps.push(launched);
  const { page } = launched;

  await page.getByTestId("sidebar-skills").click();
  await page.getByTestId("skills-page-plugins").click();
  const panel = page.getByTestId("plugins-panel");
  await expect(panel.getByTestId("plugins-view-installed")).toHaveText("Installed · 2", { timeout: UI_MS });
  await panel.getByTestId("plugins-add-repo").click();
  const dialog = page.getByTestId("plugins-add-repo-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });

  // A source that could be read as a flag or a shell never reaches the CLI.
  await dialog.getByTestId("plugins-add-repo-source").fill("--help");
  await dialog.getByTestId("plugins-add-repo-submit").click();
  await expect(dialog.getByTestId("plugins-add-repo-error")).toHaveText("That is not a repository address.");
  // The CLI's own error comes back.
  await dialog.getByTestId("plugins-add-repo-source").fill("acme/missing");
  await dialog.getByTestId("plugins-add-repo-submit").click();
  await expect(dialog.getByTestId("plugins-add-repo-error")).toContainText("repository not found", { timeout: UI_MS });
  // A good one: added, and its plugin is under Discover.
  await dialog.getByTestId("plugins-add-repo-source").fill("acme/claude-plugins");
  await dialog.getByTestId("plugins-add-repo-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(panel.getByTestId("plugins-added")).toHaveText("Added kit: 1 plugin under Discover.");
  await expect(panel).toHaveAttribute("data-view", "discover");
  await expect(panel.locator('[data-key="figma@kit"]')).toBeVisible({ timeout: UI_MS });
  expect(readFileSync(join(config, "plugins", ".added-source"), "utf8")).toBe("acme/claude-plugins\n");
  await screenshot(page, "plugins-panel-add-from-repo", "added");
});
