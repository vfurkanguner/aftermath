// Workspaces: Personal and organizations (Goal 5; artboard current-V2HomeWorkspaces).
// On the real built app with the demo workspace.
// Organizations are seeded the way the "Create an organization" and "Share board" flows store them
// (localStorage "aftermath.workspaces"): Acme (5 members) holds the comet board, Globex holds none.
// Design sync 2026-12-14: one picker tile per workspace in the rail, then "+". UI v3: the panel's
// header ("Acme ⌄") opens a workspace menu that switches too.
//  - workspaces-switch: the rail has a tile for Acme, Globex, then Personal (its letter "P": signed
//    out), Personal current (pressed, its bar shown), then "+"; no menu opens from a tile. Personal
//    shows every local board but comet; a click on Acme makes it current (ring and bar move) and
//    narrows the rail and the panel to comet, kept across a reload; an organization with no boards
//    says so and leads back to Personal.
//  - workspaces-add-project-goes-to-personal: Add project in the rail while Acme is current adds a
//    local board, so the rail switches to Personal and the new project shows there.
//  - workspaces-create-organization: the rail's "+" (Create an organization) walks its four steps
//    (design V2CreateOrgName/Invite/Connect/Done): name and address, invites, tools (not
//    connectable yet), the local boards to move in; closing the last step (Escape) makes it, as
//    "Open" does, and it is current with the board moved.
//  - workspaces-themes: the picker tiles in every theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { showSidebarTab } from "./helpers/sidebar-tab";
import { type ElectronApplication, expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, repoOf, UI_MS, type P10Env } from "./helpers/phase10";
import { repoName, stubFolderDialog } from "./helpers/project";
import { createReporter } from "./helpers/report";

/** The All projects header's count ("3 projects · 1 running"): the panel lists chats, not projects. */
const allCount = (page: Page): Locator => page.getByTestId("sidebar-all-count");

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-workspaces");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The demo workspace, launched, with Acme (holding comet) and Globex (empty) on this Mac. */
async function setup(): Promise<{ app: ElectronApplication; page: Page; seed: DemoSeed }> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { app, page } = await launchTracked(tr, h);
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  await page.evaluate((comet) => {
    window.localStorage.setItem(
      "aftermath.workspaces",
      JSON.stringify({
        organizations: [
          { id: "acme", name: "Acme", members: 5 },
          { id: "globex", name: "Globex" },
        ],
        current: "personal",
        boards: { [comet]: "acme" },
      }),
    );
    window.localStorage.removeItem("aftermath.rail.project");
  }, seed.projectIds.comet!);
  await page.reload();
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  return { app, page, seed };
}

/** A workspace's picker tile in the rail. */
const tileOf = (page: Page, id: string): Locator =>
  page.getByTestId("rail").locator(`[data-testid="rail-workspace"][data-workspace-id="${id}"]`);

/** The current workspace's tile is pressed and shows its bar; the others are not. */
const expectCurrent = async (page: Page, id: string): Promise<void> => {
  await expect(page.locator('[data-testid="rail-workspace"][data-current="true"]')).toHaveAttribute("data-workspace-id", id, { timeout: UI_MS });
  await expect(tileOf(page, id)).toHaveAttribute("aria-pressed", "true");
  await expect(tileOf(page, id).getByTestId("rail-workspace-bar")).toHaveCSS("opacity", "1");
};

test("workspaces-switch", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup();
  const rail = page.getByTestId("rail");
  const comet = seed.projectIds.comet!;
  const all = Object.values(seed.projectIds);
  const local = all.length - 1;

  // The picker: a tile per organization, then Personal; then "+". No menu.
  const tiles = rail.getByTestId("rail-workspace");
  await expect(tiles).toHaveCount(3, { timeout: UI_MS });
  await expect(tiles.nth(0)).toHaveAttribute("data-workspace-id", "acme");
  await expect(tiles.nth(0)).toHaveAttribute("data-organization", "true");
  await expect(tiles.nth(0)).toHaveText("A");
  await expect(tiles.nth(1)).toHaveAttribute("data-workspace-id", "globex");
  await expect(tiles.nth(1)).toHaveText("G");
  await expect(tiles.nth(2)).toHaveAttribute("data-workspace-id", "personal");
  await expect(tiles.nth(2)).toHaveAttribute("data-organization", "false");
  await expect(tiles.nth(2)).toHaveAttribute("aria-label", "Personal");
  await expect(tiles.nth(2)).toHaveText("P");
  const plus = rail.getByTestId("rail-create-organization");
  await expect(plus).toHaveAttribute("aria-label", "Create an organization");
  expect((await plus.boundingBox())!.y).toBeGreaterThan((await tiles.nth(2).boundingBox())!.y);
  await expectCurrent(page, "personal");
  await expect(tileOf(page, "acme")).toHaveAttribute("aria-pressed", "false");
  await expect(tileOf(page, "acme").getByTestId("rail-workspace-bar")).toHaveCSS("opacity", "0");

  // Personal: the local boards, comet (shared into Acme) is not among them.
  await expect(page.getByTestId("sidebar-project")).toHaveCount(local, { timeout: UI_MS });
  await expect(page.locator(`[data-testid="sidebar-project"][data-project-id="${comet}"]`)).toHaveCount(0);
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`));

  // Hovering a tile names it with its members and boards; nothing else opens.
  await tileOf(page, "acme").hover();
  await expect(page.getByRole("tooltip")).toContainText("5 members · 1 shared board", { timeout: UI_MS });
  await expect(page.getByTestId("rail-workspace-menu")).toHaveCount(0);
  await screenshot(page, "workspaces-switch", "picker");

  // Acme: the ring and the bar move; the rail and the panel show comet only.
  await tileOf(page, "acme").click();
  await expect(page.getByTestId("rail-workspace-menu")).toHaveCount(0);
  await expectCurrent(page, "acme");
  await expect(tileOf(page, "personal")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-id", comet);
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/);
  await page.mouse.move(400, 400);
  await screenshot(page, "workspaces-switch", "acme");

  // UI v3: the panel's header names the workspace; its menu lists them all (Acme ticked), with
  // Invite people and Organization settings in an organization, and switches like the tiles.
  await expect(page.getByTestId("sidebar-all-name")).toHaveText("Acme");
  await page.getByTestId("sidebar-workspace-menu").click();
  const menu = page.getByTestId("sidebar-workspaces-menu");
  await expect(menu.getByTestId("sidebar-workspace-option")).toHaveCount(3, { timeout: UI_MS });
  await expect(menu.locator('[data-testid="sidebar-workspace-option"][data-workspace-id="acme"]')).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByTestId("sidebar-workspace-invite")).toBeVisible();
  await expect(menu.getByTestId("sidebar-workspace-settings")).toBeVisible();
  await expect(menu.getByTestId("sidebar-create-organization")).toBeVisible();
  await screenshot(page, "workspaces-switch", "workspace-menu");
  await menu.locator('[data-testid="sidebar-workspace-option"][data-workspace-id="personal"]').click();
  await expectCurrent(page, "personal");
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`), { timeout: UI_MS });
  await tileOf(page, "acme").click();
  await expectCurrent(page, "acme");

  // Kept across a reload.
  await page.reload();
  await expectCurrent(page, "acme");
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/, { timeout: UI_MS });

  // Globex has no boards: the panel says so and leads back to Personal.
  await tileOf(page, "globex").click();
  await expectCurrent(page, "globex");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(0, { timeout: UI_MS });
  const empty = page.getByTestId("projects-empty");
  await expect(empty).toHaveAttribute("data-workspace-id", "globex");
  await expect(empty).toContainText("No shared boards in Globex yet");
  await screenshot(page, "workspaces-switch", "empty-organization");
  await empty.getByTestId("projects-empty-personal").click();
  await expectCurrent(page, "personal");
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`), { timeout: UI_MS });
  evidence("workspaces-switch", { projects: all.length, local, organizations: 2 });
});

test("workspaces-add-project-goes-to-personal", async () => {
  test.setTimeout(120_000);
  const { app, page, seed } = await setup();
  const local = Object.values(seed.projectIds).length - 1;

  // In Acme: only comet.
  await tileOf(page, "acme").click();
  await expectCurrent(page, "acme");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });

  // Add a project is the last row under Projects (the rail has no Add-project tile): a new
  // project is a local board, so it lands in Personal and the picker follows.
  await expect(page.getByTestId("rail").getByTestId("rail-add-project")).toHaveCount(0);
  const repo = repoOf(tr);
  await stubFolderDialog(app, repo);
  await showSidebarTab(page, "projects");
  const plus = page.getByTestId("sidebar-projects").getByTestId("add-project");
  await expect(plus).toHaveAccessibleName("Add a project");
  await plus.click();
  await expectCurrent(page, "personal");
  const added = page.locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`);
  await expect(added).toBeVisible({ timeout: UI_MS });
  // It sits under Projects as an accordion of its own.
  await expect(page.getByTestId("sidebar-projects").locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`)).toHaveCount(1);
  await expect(added.getByTestId("sidebar-project-toggle")).toHaveAttribute("aria-expanded", /^(true|false)$/);
  await expect(page.getByTestId("sidebar-project")).toHaveCount(local + 1, { timeout: UI_MS });
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "workspaces-add-project-goes-to-personal", "added");
  evidence("workspaces-add-project-goes-to-personal", { personalBoards: local + 1 });
});

test("workspaces-create-organization", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup();
  const rail = page.getByTestId("rail");
  const comet = seed.projectIds.comet!;
  const local = Object.values(seed.projectIds).filter((id) => id !== comet);

  await rail.getByTestId("rail-create-organization").click();
  const dialog = page.getByTestId("create-org-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });

  // 1 · Name and address: the address follows the name; nothing goes on without a name.
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "1");
  await dialog.getByTestId("create-org-next").click();
  await expect(dialog).toContainText("Name the organization.");
  await dialog.getByTestId("create-org-name").fill("Initech Labs");
  await expect(dialog.getByTestId("create-org-address")).toHaveValue("initech-labs");
  await expect(dialog.getByTestId("create-org-tile")).toHaveText("I");
  // Signed out: no work email, so joining by domain is off.
  await expect(dialog.getByTestId("create-org-join-by-domain")).toBeDisabled();
  await screenshot(page, "workspaces-create-organization", "name");
  await dialog.getByTestId("create-org-next").click();

  // 2 · Invite: addresses become rows with a role; a bad one is named.
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "2");
  await dialog.getByTestId("create-org-invite-input").fill("ayse@initech.dev, mert@initech.dev, nope");
  await dialog.getByTestId("create-org-invite-add").click();
  await expect(dialog.getByTestId("create-org-invitee")).toHaveCount(2);
  await expect(dialog.getByTestId("create-org-invite-note")).toContainText("Not an email: nope");
  await screenshot(page, "workspaces-create-organization", "invite");
  await dialog.getByTestId("create-org-next").click();

  // 3 · Connect: GitHub, Jira, Linear, not connectable yet.
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "3");
  await expect(dialog.getByTestId("create-org-connect-github")).toBeDisabled();
  await expect(dialog.getByTestId("create-org-tool-jira")).toBeVisible();
  await expect(dialog.getByTestId("create-org-tool-linear")).toBeVisible();
  // UI v2 audit: each tool shows its real logo from the shared logo set.
  for (const tool of ["github", "jira", "linear"]) {
    await expect(dialog.getByTestId(`create-org-tool-${tool}`).locator(`[data-brand-logo="${tool}"]`)).toBeVisible();
  }
  await screenshot(page, "workspaces-create-organization", "connect");
  await dialog.getByTestId("create-org-skip").click();

  // 4 · Move boards in: the local boards, all ticked; untick all but the first.
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "4");
  await expect(dialog.getByTestId("create-org-summary")).toContainText("2 people to invite");
  const boards = dialog.getByTestId("create-org-board");
  await expect(boards).toHaveCount(local.length);
  await expect(dialog.locator(`[data-testid="create-org-board"][data-board-id="${comet}"]`)).toHaveCount(0);
  await expect(dialog.locator('[data-testid="create-org-board"][aria-checked="true"]')).toHaveCount(local.length);
  for (let i = 1; i < local.length; i++) {
    await boards.nth(i).click();
    await expect(boards.nth(i)).toHaveAttribute("aria-checked", "false");
  }
  const ticked = dialog.locator('[data-testid="create-org-board"][aria-checked="true"]');
  await expect(ticked).toHaveCount(1);
  const moved = await ticked.getAttribute("data-board-id");
  await screenshot(page, "workspaces-create-organization", "done");
  await expect(dialog.getByTestId("create-org-open")).toBeVisible();
  // Step 4 says "Initech Labs is ready": closing it with Escape is the same as Open (nothing dropped).
  await page.keyboard.press("Escape");

  // Initech Labs is the current workspace and holds the one board moved in.
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  // A tile of its own, after the other organizations and before Personal, current.
  const tiles = rail.getByTestId("rail-workspace");
  await expect(tiles).toHaveCount(4, { timeout: UI_MS });
  const initech = tiles.nth(2);
  await expect(initech).toHaveAttribute("data-organization", "true");
  await expect(initech).toHaveAttribute("aria-label", "Initech Labs");
  await expect(initech).toHaveText("I");
  await expect(initech).toHaveAttribute("data-current", "true");
  await expect(tiles.nth(3)).toHaveAttribute("data-workspace-id", "personal");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-id", moved!);
  await initech.hover();
  await expect(page.getByRole("tooltip")).toContainText("1 member · 1 shared board", { timeout: UI_MS });
  evidence("workspaces-create-organization", { localBoards: local.length, moved: 1, invites: 2 });
});

test("workspaces-themes", async () => {
  test.setTimeout(120_000);
  const { page } = await setup();
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expect(page.getByTestId("rail-workspace")).toHaveCount(3);
    await expectCurrent(page, "personal");
    await page.getByTestId("rail").screenshot({ path: test.info().outputPath(`workspaces-${theme.id}.png`) });
  }
  evidence("workspaces-themes", { themes: DS_THEMES.length });
});
