// UI 11 (owner request 2026-12-12, "make the Git screens nicer, more colorful and with icons;
// analyse the spacing and set it right"): Source Control's file rows carry their type's tinted
// icon and their change as a tinted letter badge (UI 8 palette), grouped under a header per
// folder with its count; each group has its kind's tinted icon; the branch, ahead/behind and the
// history's lanes and ref chips use palette hues; a clean tree shows the UI 8 illustration. On
// the real built app, with audit screenshots in every theme.
//
// How this can fail (written before the code):
// - a row's badge is untinted, or two kinds of change share a hue (added and untracked alike);
// - a badge's letter falls under 4.5:1 on its tint in some theme;
// - files of a folder are not grouped, or the folder's count is wrong;
// - a group header has no icon, or the staged and unstaged groups look the same;
// - the history's lanes or chips keep the old lane colours (not the palette);
// - the clean state is an icon instead of the illustration.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git } from "./helpers/board";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { openScmFromSidebar } from "./helpers/scm";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
const ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
};

/** A bare `main` with one commit; the project a clone of it on `main`, one commit ahead of `origin/main`. */
function makeRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-ui11-"));
  const bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, "src/old.ts"), "export const old = 1;\n");
  writeFileSync(join(seed, "README.md"), "# Project\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");
  const repo = mkdtempSync(join(parent, "proj-"));
  git(parent, "clone", "-q", bare, repo);
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "# Project\n\nMore.\n");
  git(repo, "commit", "-q", "-am", "readme");
  return repo;
}

const contrast = (a: readonly number[], b: readonly number[]): number => {
  const lum = (c: readonly number[]) => {
    const [r, g, b2] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/** Waits out the theme's colour transitions, then reads every badge's text and fill as RGB. */
async function badgeColours(page: Page, scope: string): Promise<ReadonlyArray<{ id: string; fg: number[]; bg: number[] }>> {
  await page.evaluate(async (sel) => {
    for (const el of document.querySelectorAll(`${sel} [data-slot]`)) void getComputedStyle(el).color;
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)))
        .map((a) => a.finished.catch(() => undefined)),
    );
  }, scope);
  return page.evaluate((sel) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgb = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    };
    return [...document.querySelectorAll<HTMLElement>(`${sel} [data-slot="badge"][data-hue]`)].map((el) => {
      const cs = getComputedStyle(el);
      return { id: `${el.dataset.change ?? el.dataset.testid ?? "badge"}:${el.dataset.hue}`, fg: rgb(cs.color), bg: rgb(cs.backgroundColor) };
    });
  }, scope);
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("ui11-source-control-rows-badges-folders-every-theme", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV, makeRepo);
  const page = e.page;

  // One of each change: staged added, staged rename, modified, deleted, untracked (two in one folder).
  writeFileSync(join(e.repo, "src/added.ts"), "export const added = 1;\n");
  git(e.repo, "add", "src/added.ts");
  git(e.repo, "mv", "src/old.ts", "src/renamed.ts");
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 2;\n");
  rmSync(join(e.repo, "README.md"));
  mkdirSync(join(e.repo, "docs"));
  writeFileSync(join(e.repo, "docs/guide.md"), "guide\n");
  writeFileSync(join(e.repo, "docs/notes.json"), "{}\n");

  const panel = await openScmFromSidebar(page, e.projectId, UI_MS);
  const row = (group: string, path: string) => panel.locator(`[data-testid="scm-row"][data-group="${group}"][data-path="${path}"]`);
  await expect(row("untracked", "docs/guide.md")).toBeVisible({ timeout: UI_MS });

  // Each change: its mark on its hue (UI v3: an icon, not a letter).
  const expectBadge = async (group: string, path: string, change: string, icon: string, hue: string) => {
    const badge = row(group, path).getByTestId("scm-row-status");
    await expect(badge.locator('[data-slot="icon"]')).toHaveAttribute("data-icon", icon);
    await expect(badge).toHaveAttribute("data-change", change);
    await expect(badge).toHaveAttribute("data-hue", hue);
  };
  await expectBadge("staged", "src/added.ts", "added", "add", "green");
  await expectBadge("staged", "src/renamed.ts", "renamed", "arrowRight", "blue");
  await expectBadge("changes", "src/app.ts", "modified", "dot", "amber");
  await expectBadge("changes", "README.md", "deleted", "minus", "red");
  await expectBadge("untracked", "docs/guide.md", "untracked", "fileAdd", "teal");

  // Each group: its kind's tinted icon, staged and unstaged in different hues.
  await expect(panel.locator('[data-testid="scm-group-staged"] [data-slot="section-header"] [data-slot="tinted-icon"]')).toHaveAttribute("data-hue", "green");
  await expect(panel.locator('[data-testid="scm-group-changes"] [data-slot="section-header"] [data-slot="tinted-icon"]')).toHaveAttribute("data-hue", "amber");
  await expect(panel.locator('[data-testid="scm-group-untracked"] [data-slot="section-header"] [data-slot="tinted-icon"]')).toHaveAttribute("data-hue", "teal");

  // Folders: a header with the count; root files have none.
  const untrackedDir = panel.locator('[data-testid="scm-group-untracked"] [data-testid="git-dir"][data-dir="docs"]');
  await expect(untrackedDir.getByTestId("git-dir-count")).toHaveText("2");
  await expect(panel.locator('[data-testid="scm-group-staged"] [data-testid="git-dir"][data-dir="src"] [data-testid="git-dir-count"]')).toHaveText("2");
  await expect(panel.locator('[data-testid="scm-group-changes"] [data-testid="git-dir"]')).toHaveCount(1);

  // File types: a code file's icon is not a data file's.
  await expect(row("changes", "src/app.ts").locator("[data-file-icon]")).toHaveAttribute("data-file-icon", "fileCode");
  await expect(row("untracked", "docs/notes.json").locator("[data-file-icon]")).toHaveAttribute("data-file-icon", "fileData");

  // Branch and ahead: tinted.
  await expect(panel.getByTestId("scm-ahead")).toHaveAttribute("data-hue", "blue");
  await expect(panel.getByTestId("scm-ahead")).toHaveText("1");

  // The selected file's diff header: its icon, its side and its change.
  await row("changes", "src/app.ts").locator("button").first().click();
  const diff = panel.getByTestId("scm-diff");
  await expect(diff).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(diff.locator('[data-slot="badge"][data-change="modified"]')).toBeVisible();
  await expect(diff.getByTestId("scm-diff-side")).toHaveText("Working tree");
  await expect(diff.getByTestId("scm-hunk").first()).toBeVisible({ timeout: UI_MS });

  // Every theme: each badge's letter readable on its tint; an audit screenshot.
  const scope = `[data-testid="scm-panel"][data-project-id="${e.projectId}"]`;
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const badges = await badgeColours(page, scope);
    expect(badges.length, theme.id).toBeGreaterThanOrEqual(6);
    for (const b of badges) expect(contrast(b.fg, b.bg), `${theme.id} ${b.id}`).toBeGreaterThanOrEqual(4.5);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `changes-${theme.id}`);
  }

  // History: lanes in palette hues, the checked-out branch's chip green.
  await panel.getByTestId("scm-tab-history").click();
  const log = panel.getByTestId("scm-log-row");
  await expect(log.first()).toContainText("readme", { timeout: UI_MS });
  await expect(log.first().locator('[data-testid="scm-log-ref"][data-head="true"]')).toHaveAttribute("data-hue", "green");
  const laneFill = await log.first().locator("circle").evaluate((c) => (c as SVGCircleElement).style.fill);
  expect(laneFill).toMatch(/^var\(--hue-[a-z]+-fg\)$/);
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const badges = await badgeColours(page, scope);
    for (const b of badges) expect(contrast(b.fg, b.bg), `${theme.id} history ${b.id}`).toBeGreaterThanOrEqual(4.5);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `history-${theme.id}`);
  }

  // A clean tree: the UI 8 illustration, not an icon.
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "all");
  await panel.getByTestId("scm-tab-changes").click();
  const clean = panel.getByTestId("scm-clean");
  await expect(clean).toBeVisible({ timeout: UI_MS });
  await expect(clean.locator('[data-slot="illustration"]')).toHaveAttribute("data-illustration", "noChanges");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `clean-${theme.id}`);
  }
});
