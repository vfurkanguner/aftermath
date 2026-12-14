// Workspaces: Personal and organizations (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md,
// Goal 5; artboard current-V2HomeWorkspaces). On the real built app with the demo workspace.
// Organizations are seeded the way the "Create an organization" and "Share board" flows store them
// (localStorage "aftermath.workspaces"): Acme (5 members) holds the comet board, Globex holds none.
// Design: docs/design/ui-v2/V2HomeWorkspaces.dc.html (menu in Sidebar.dc.html).
//  - workspaces-switch: the tile starts on Personal (its letter "P": signed out); its menu lists
//    Acme and Globex with their members and shared boards, then Personal ("Only you · local
//    boards"), a check on the current one. Personal shows every local board but comet; picking Acme
//    switches the tile (letter "A") and narrows the rail and the panel to comet, kept across a
//    reload; an organization with no boards says so and leads back to Personal.
//  - workspaces-add-project-goes-to-personal: Add project in the rail while Acme is current adds a
//    local board, so the rail switches to Personal and the new project shows there.
//  - workspaces-create-organization: "Create an organization" in the menu walks its four steps
//    (design V2CreateOrgName/Invite/Connect/Done): name and address, invites, tools (not
//    connectable yet), the local boards to move in; closing the last step (Escape) makes it, as
//    "Open" does, and it is current with the board moved.
//  - workspaces-themes: the tile and its menu in every theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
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

const openMenu = async (page: Page) => {
  // Hover opens it (a click right after keeps it open).
  await page.mouse.move(0, 0);
  await page.getByTestId("rail-workspace").hover();
  const menu = page.getByTestId("rail-workspace-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  return menu;
};

test("workspaces-switch", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup();
  const rail = page.getByTestId("rail");
  const tile = rail.getByTestId("rail-workspace");
  const comet = seed.projectIds.comet!;
  const all = Object.values(seed.projectIds);
  const local = all.length - 1;

  // Personal: the local boards, comet (shared into Acme) is not among them.
  await expect(tile).toHaveAttribute("data-workspace-id", "personal");
  await expect(tile).toHaveAttribute("aria-label", "Workspace: Personal");
  await expect(tile).toHaveText("P");
  await expect(rail.getByTestId("rail-project")).toHaveCount(local, { timeout: UI_MS });
  await expect(rail.locator(`[data-testid="rail-project"][data-project-id="${comet}"]`)).toHaveCount(0);
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`));

  // The menu: the organizations, then Personal; a check on the current one.
  let menu = await openMenu(page);
  const items = menu.getByTestId("rail-workspace-item");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("Acme");
  await expect(items.nth(0).getByTestId("rail-workspace-detail")).toHaveText("5 members · 1 shared board");
  await expect(items.nth(1)).toContainText("Globex");
  await expect(items.nth(1).getByTestId("rail-workspace-detail")).toHaveText("1 member · no shared boards");
  await expect(items.nth(2)).toHaveAttribute("data-workspace-id", "personal");
  await expect(items.nth(2)).toHaveAttribute("data-current", "true");
  await expect(items.nth(2).getByTestId("rail-workspace-detail")).toHaveText("Only you · local boards");
  await expect(menu.getByTestId("rail-create-organization")).toHaveText("Create an organization");
  await expect(menu.getByTestId("rail-organization-settings")).toHaveText("Organization settings");
  await screenshot(page, "workspaces-switch", "menu");

  // Acme: the tile switches; the rail and the panel show comet only.
  await items.nth(0).click();
  await expect(menu).toBeHidden({ timeout: UI_MS });
  await expect(tile).toHaveAttribute("data-workspace-id", "acme");
  await expect(tile).toHaveAttribute("data-organization", "true");
  await expect(tile).toHaveText("A");
  await expect(rail.getByTestId("rail-project")).toHaveCount(1, { timeout: UI_MS });
  await expect(rail.getByTestId("rail-project")).toHaveAttribute("data-project-id", comet);
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/);
  await screenshot(page, "workspaces-switch", "acme");

  // Kept across a reload.
  await page.reload();
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("data-workspace-id", "acme", { timeout: UI_MS });
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/, { timeout: UI_MS });

  // Globex has no boards: the panel says so and leads back to Personal.
  menu = await openMenu(page);
  await menu.locator('[data-testid="rail-workspace-item"][data-workspace-id="globex"]').click();
  await expect(rail.getByTestId("rail-project")).toHaveCount(0, { timeout: UI_MS });
  const empty = page.getByTestId("projects-empty");
  await expect(empty).toHaveAttribute("data-workspace-id", "globex");
  await expect(empty).toContainText("No shared boards in Globex yet");
  await screenshot(page, "workspaces-switch", "empty-organization");
  await empty.getByTestId("projects-empty-personal").click();
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("data-workspace-id", "personal", { timeout: UI_MS });
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`), { timeout: UI_MS });
  evidence("workspaces-switch", { projects: all.length, local, organizations: 2 });
});

test("workspaces-add-project-goes-to-personal", async () => {
  test.setTimeout(120_000);
  const { app, page, seed } = await setup();
  const rail = page.getByTestId("rail");
  const tile = rail.getByTestId("rail-workspace");
  const local = Object.values(seed.projectIds).length - 1;

  // In Acme: only comet.
  const menu = await openMenu(page);
  await menu.locator('[data-testid="rail-workspace-item"][data-workspace-id="acme"]').click();
  await expect(tile).toHaveAttribute("data-workspace-id", "acme", { timeout: UI_MS });
  await expect(rail.getByTestId("rail-project")).toHaveCount(1, { timeout: UI_MS });

  // Add project: a new project is a local board, so it lands in Personal and the rail follows.
  const repo = repoOf(tr);
  await stubFolderDialog(app, repo);
  await rail.getByTestId("rail-add-project").click();
  await expect(tile).toHaveAttribute("data-workspace-id", "personal", { timeout: UI_MS });
  await expect(rail.locator(`[data-testid="rail-project"][data-project-name="${repoName(repo)}"]`)).toBeVisible({ timeout: UI_MS });
  await expect(rail.getByTestId("rail-project")).toHaveCount(local + 1, { timeout: UI_MS });
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "workspaces-add-project-goes-to-personal", "added");
  evidence("workspaces-add-project-goes-to-personal", { personalBoards: local + 1 });
});

test("workspaces-create-organization", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup();
  const rail = page.getByTestId("rail");
  const tile = rail.getByTestId("rail-workspace");
  const comet = seed.projectIds.comet!;
  const local = Object.values(seed.projectIds).filter((id) => id !== comet);

  const menu = await openMenu(page);
  await menu.getByTestId("rail-create-organization").click();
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
  await expect(tile).toHaveAttribute("data-organization", "true", { timeout: UI_MS });
  await expect(tile).toHaveText("I");
  await expect(rail.getByTestId("rail-project")).toHaveCount(1, { timeout: UI_MS });
  await expect(rail.getByTestId("rail-project")).toHaveAttribute("data-project-id", moved!);
  const after = await openMenu(page);
  await expect(after.getByTestId("rail-workspace-item")).toHaveCount(4);
  await expect(after.getByTestId("rail-workspace-item").nth(2)).toContainText("Initech Labs");
  await expect(after.getByTestId("rail-workspace-item").nth(2).getByTestId("rail-workspace-detail")).toHaveText("1 member · 1 shared board");
  evidence("workspaces-create-organization", { localBoards: local.length, moved: 1, invites: 2 });
});

test("workspaces-themes", async () => {
  test.setTimeout(120_000);
  const { page } = await setup();
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const menu = await openMenu(page);
    await expect(menu.getByTestId("rail-workspace-item")).toHaveCount(3);
    await page.screenshot({ path: test.info().outputPath(`workspaces-${theme.id}.png`) });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden({ timeout: UI_MS });
  }
  evidence("workspaces-themes", { themes: DS_THEMES.length });
});
