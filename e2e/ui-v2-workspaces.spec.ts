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
//  - workspaces-create-organization: the rail's "+" (Create an organization) opens its first step
//    (design V2CreateOrgName): name and address. UI v3 P8e: Continue makes the organization in the
//    cloud, so signed out it asks for a sign-in (to Settings › Accounts) and makes nothing. The
//    signed-in walk is in settings-organization.spec.ts.
//  - workspaces-themes: the picker tiles in every theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { closeWorkspaceMenu, openCreateOrganization, openWorkspaceMenu, pickWorkspace, workspaceButton, workspaceOption } from "./helpers/workspace-menu";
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
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });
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
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });
  // A project's row shows while the threads are grouped by project.
  await showSidebarTab(page, "projects");
  return { app, page, seed };
}

/** The header names the current workspace. */
const expectCurrent = async (page: Page, id: string): Promise<void> => {
  await expect(workspaceButton(page)).toHaveAttribute("data-workspace-id", id, { timeout: UI_MS });
};

test("workspaces-switch", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup();
  const comet = seed.projectIds.comet!;
  const all = Object.values(seed.projectIds);
  const local = all.length - 1;

  await expectCurrent(page, "personal");
  await expect(page.getByTestId("sidebar-all-name")).toHaveText("Personal");

  // Personal: the local boards, comet (shared into Acme) is not among them.
  await expect(page.getByTestId("sidebar-project")).toHaveCount(local, { timeout: UI_MS });
  await expect(page.locator(`[data-testid="sidebar-project"][data-project-id="${comet}"]`)).toHaveCount(0);
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`));

  // The header's menu: Personal and the organizations, each with its people and projects, the
  // current one ticked; then Create an organization. No organization rows while Personal is current.
  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByTestId("sidebar-workspace-option")).toHaveCount(3, { timeout: UI_MS });
  await expect(workspaceOption(page, "personal")).toHaveAttribute("aria-checked", "true");
  await expect(workspaceOption(page, "acme")).toHaveAttribute("aria-checked", "false");
  await expect(workspaceOption(page, "acme")).toContainText("5 members · 1 project");
  await expect(workspaceOption(page, "globex")).toContainText("no projects");
  await expect(menu.getByTestId("sidebar-workspace-invite")).toHaveCount(0);
  await expect(menu.getByTestId("sidebar-create-organization")).toHaveText("Create an organization");
  await screenshot(page, "workspaces-switch", "picker");

  // Acme: the header names it; the panel shows comet only.
  await workspaceOption(page, "acme").click();
  await expect(page.getByTestId("sidebar-workspaces-menu")).toHaveCount(0);
  await expectCurrent(page, "acme");
  await expect(page.getByTestId("sidebar-all-name")).toHaveText("Acme");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-project")).toHaveAttribute("data-project-id", comet);
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/);
  await page.mouse.move(400, 400);
  await screenshot(page, "workspaces-switch", "acme");

  // In an organization the menu adds Invite people and Organization settings; a pick switches back.
  await openWorkspaceMenu(page);
  await expect(workspaceOption(page, "acme")).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByTestId("sidebar-workspace-invite")).toBeVisible();
  await expect(menu.getByTestId("sidebar-workspace-settings")).toBeVisible();
  await screenshot(page, "workspaces-switch", "workspace-menu");
  await workspaceOption(page, "personal").click();
  await expectCurrent(page, "personal");
  await expect(allCount(page)).toHaveText(new RegExp(`^${local} projects?( ·|$)`), { timeout: UI_MS });
  await pickWorkspace(page, "acme");
  await expectCurrent(page, "acme");

  // Kept across a reload.
  await page.reload();
  await expectCurrent(page, "acme");
  await expect(allCount(page)).toHaveText(/^1 project( ·|$)/, { timeout: UI_MS });

  // Globex has no boards: the panel says so and leads back to Personal.
  await pickWorkspace(page, "globex");
  await expectCurrent(page, "globex");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(0, { timeout: UI_MS });
  const empty = page.getByTestId("projects-empty");
  await expect(empty).toHaveAttribute("data-workspace-id", "globex");
  await expect(empty).toContainText("No projects in Globex yet");
  await screenshot(page, "workspaces-switch", "empty-organization");
  await expect(empty.getByTestId("projects-empty-share")).toBeVisible();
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
  await pickWorkspace(page, "acme");
  await expectCurrent(page, "acme");
  await expect(page.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });

  // An organization shares projects: "Add a project" (a local one) is Personal's, its last row.
  await expect(page.getByTestId("add-project")).toHaveCount(0);
  await pickWorkspace(page, "personal");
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
  const { page } = await setup();

  const dialog = await openCreateOrganization(page);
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

  // P8e: the organization is made in the cloud, so signed out it asks for a sign-in and makes nothing.
  await dialog.getByTestId("create-org-next").click();
  const problem = dialog.getByTestId("create-org-cloud-error");
  await expect(problem).toHaveAttribute("data-sign-in", "true", { timeout: UI_MS });
  await expect(problem).toContainText("Sign in to Aftermath first");
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "1");
  await screenshot(page, "workspaces-create-organization", "sign-in-first");
  // Sign in takes the person to Settings › Accounts; the dialog closes, still with nothing made.
  await dialog.getByTestId("create-org-sign-in").click();
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  await expect(page.locator('[data-testid="settings-panel"][data-state="ready"]')).toHaveAttribute("data-tab", "accounts", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await openWorkspaceMenu(page);
  await expect(page.getByTestId("sidebar-workspace-option")).toHaveCount(3);
  await closeWorkspaceMenu(page);
  const stored = await page.evaluate(() => JSON.parse(window.localStorage.getItem("aftermath.workspaces") ?? "{}") as { organizations: { name: string }[] });
  expect(stored.organizations.map((o) => o.name)).toEqual(["Acme", "Globex"]);
  // The signed-in walk (cloud organization, invite link, invites, boards moved in) is
  // settings-organization's settings-org-create-in-cloud-then-deep-link-join.
  evidence("workspaces-create-organization", { signedOut: true, made: 0 });
});

test("workspaces-themes", async () => {
  test.setTimeout(120_000);
  const { page } = await setup();
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expectCurrent(page, "personal");
    await openWorkspaceMenu(page);
    await expect(page.getByTestId("sidebar-workspace-option")).toHaveCount(3);
    await screenshot(page, "workspaces-themes", theme.id);
    await closeWorkspaceMenu(page);
    await page.getByTestId("sidebar").screenshot({ path: test.info().outputPath(`workspaces-${theme.id}.png`) });
  }
  evidence("workspaces-themes", { themes: DS_THEMES.length });
});
