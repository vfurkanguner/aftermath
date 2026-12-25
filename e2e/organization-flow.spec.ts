// An organization, walked as people do: make it while signed out, sign in, come back to what was
// typed; invite from the workspace menu; share a project into it; the person invited joins from
// Settings; taken out again, their Mac says so. Against the real Worker's teams and boards routes.
//
// How this can fail (written before the test):
// - Sign in from Create an organization loses the typed name, or leaves the person in Settings;
// - Invite people only opens Settings;
// - a shared project stays in Personal, so the organization looks empty after sharing;
// - joining by an email invite leaves no organization in the workspace menu;
// - a person removed from it keeps a menu entry nothing explains.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, capturedUrls, signInAccount } from "./helpers/phase14-pairing";
import { closeSettings, openSettings } from "./helpers/phase9";
import { target } from "./helpers/target";
import { openCreateOrganization, workspaceButton } from "./helpers/workspace-menu";

test.skip(target() === "packaged", "the packaged app ignores test switches (capture browser)");

const SHOTS = join(import.meta.dirname, "artifacts", "organization-flow");
let instances: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

test.afterEach(async () => {
  await disposeInstances(instances);
  instances = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

const shot = (page: Page, name: string) => page.screenshot({ path: join(SHOTS, `${name}.png`) });

test("organization-make-invite-share-join-leave", async () => {
  test.setTimeout(300_000);
  mkdirSync(SHOTS, { recursive: true });
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const auth = { issuer, browser };
  const teams = issuer.teams!;
  const { owner, ayse } = FAKE_ACCOUNTS;
  const env = accountEnv(issuer);
  const o = await launchInstance("A", { env });
  instances.push(o);
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], { cwd: o.repo });

  // Signed out: Settings › Organization offers Sign in, not a sentence about where to go.
  let panel = await openSettings(o.page, "org");
  await expect(panel.getByTestId("org-sign-in")).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("org-signed-out")).toContainText("Work on projects with your team");
  await shot(o.page, "settings-signed-out");
  // An invite link pasted here is kept through the sign-in by the join dialog.
  await panel.getByTestId("org-join-link-input").fill("https://auth.example.test/join/l-abcdefgh.abcdefghijklmnop0123");
  await panel.getByTestId("org-join-link-continue").click();
  const waiting = o.page.getByTestId("app-link-join");
  await expect(waiting).toHaveAttribute("data-phase", "sign-in", { timeout: UI_MS });
  await shot(o.page, "join-signed-out");
  await waiting.getByTestId("app-link-join-cancel").click();
  await expect(waiting).toHaveCount(0);

  // Create an organization asks to sign in; the typed name waits.
  let dialog = await openCreateOrganization(o.page);
  await dialog.getByTestId("create-org-name").fill("Globex");
  await dialog.getByTestId("create-org-next").click();
  await expect(dialog.getByTestId("create-org-cloud-error")).toBeVisible({ timeout: UI_MS });
  await shot(o.page, "create-sign-in-first");
  await dialog.getByTestId("create-org-sign-in").click();
  await expect(o.page.getByTestId("settings-panel")).toBeVisible({ timeout: UI_MS });
  const before = (await capturedUrls(o)).length;
  await o.page.getByTestId("sign-in-aftermath").click();
  await expect.poll(async () => (await capturedUrls(o)).length, { timeout: UI_MS }).toBeGreaterThan(before);
  issuer.setNextLogin("owner");
  await (await browser.follow((await capturedUrls(o)).at(-1)!)).close();
  dialog = o.page.getByTestId("create-org-dialog");
  await expect(dialog.getByTestId("create-org-name")).toHaveValue("Globex", { timeout: 20_000 });
  await expect(o.page.getByTestId("settings-panel")).toHaveCount(0);
  await dialog.getByTestId("create-org-next").click();
  await expect(dialog.locator('[data-step="invite"]')).toHaveCount(1, { timeout: UI_MS });
  await shot(o.page, "invite-your-team");
  // Closed here: the organization is made and in front.
  await dialog.getByTestId("create-org-close").click();
  await expect(workspaceButton(o.page)).toContainText("Globex", { timeout: UI_MS });
  const teamId = (await workspaceButton(o.page).getAttribute("data-workspace-id"))!;
  await expect(o.page.getByTestId("projects-empty")).toBeVisible();
  await shot(o.page, "no-projects-yet");

  // Invite people: the workspace menu opens the dialog itself, for this organization.
  await workspaceButton(o.page).click();
  await shot(o.page, "organization-menu");
  await o.page.getByTestId("sidebar-workspace-invite").click();
  const invite = o.page.getByTestId("org-invite-dialog");
  await expect(invite).toContainText("Invite to Globex", { timeout: UI_MS });
  await invite.getByTestId("org-invite-email").fill(ayse.email);
  await invite.getByTestId("org-invite-send").click();
  await expect(invite).toHaveCount(0, { timeout: UI_MS });
  panel = o.page.getByTestId("settings-org");
  await expect(panel.getByTestId("org-waiting").getByTestId("org-invited")).toContainText("Invited today", { timeout: UI_MS });
  await expect(o.page.getByTestId("toast-host")).toContainText(`Invite sent to ${ayse.email}.`);
  await shot(o.page, "organization-settings");

  // Share a project from the empty list: pick it, share, and find it in the organization.
  await expect(panel.getByTestId("org-boards")).toContainText("No projects in Globex yet");
  await panel.getByTestId("org-share-project").click();
  const pick = o.page.getByTestId("share-project-pick");
  await expect(pick).toContainText("Pick the project Globex should work on.", { timeout: UI_MS });
  await shot(o.page, "share-pick-a-project");
  await pick.getByTestId("share-project-option").first().click();
  const share = o.page.getByTestId("share-board-dialog");
  await expect(share.getByTestId(`share-where-org-${teamId}`)).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await shot(o.page, "share-where");
  await share.getByTestId("share-next").click();
  await shot(o.page, "share-people");
  await share.getByTestId("share-submit").click();
  await expect(share).toHaveCount(0, { timeout: UI_MS });
  await expect(o.page.getByTestId("toast-host")).toContainText("Shared with Globex", { timeout: UI_MS });
  await expect(o.page.getByTestId("projects-empty")).toHaveCount(0);
  await shot(o.page, "shared-in-the-organization");
  panel = await openSettings(o.page, "org");
  await expect(panel.getByTestId("org-board")).toHaveAttribute("data-shared", "true", { timeout: UI_MS });
  await closeSettings(o.page);

  // Ayşe: an invitation card and Start or join; she joins, and the organization is in front.
  const c = await launchInstance("B", { env });
  instances.push(c);
  await signInAccount(auth, c, "ayse");
  panel = await openSettings(c.page, "org");
  await expect(panel.getByTestId("org-invite")).toContainText(`Invited by ${owner.email}`, { timeout: UI_MS });
  await expect(panel.getByTestId("org-none")).toBeVisible();
  await shot(c.page, "invitation-and-start");
  await panel.getByTestId("org-invite-join").click();
  const consent = c.page.getByTestId("org-invite-consent");
  await expect(consent.getByTestId("org-consent-denies")).toContainText("See projects you were not given", { timeout: UI_MS });
  await shot(c.page, "invitation-consent");
  await consent.getByTestId("org-invite-accept").click();
  await expect(c.page.getByTestId("toast-host")).toContainText("You joined Globex.", { timeout: UI_MS });
  await expect(workspaceButton(c.page)).toHaveAttribute("data-workspace-id", teamId);
  await closeSettings(c.page);

  // The owner changes her role, then takes her out; each says it is done.
  panel = await openSettings(o.page, "org");
  const row = panel.locator(`[data-testid="org-member"][data-email="${ayse.email}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  await shot(o.page, "members");
  await row.getByTestId("org-member-role").click();
  await expect(o.page.getByTestId("org-role-member")).toContainText("Works on the projects they were given");
  await shot(o.page, "member-role");
  await o.page.getByTestId("org-role-viewer").click();
  await expect(o.page.getByTestId("toast-host")).toContainText(`${ayse.email} is now Viewer.`, { timeout: UI_MS });
  // Its only owner cannot just leave: someone takes over first.
  await panel.getByTestId("org-menu").click();
  await o.page.getByTestId("org-leave").click();
  const leave = o.page.getByTestId("org-leave-dialog");
  await expect(leave).toContainText("You are the only owner. Choose who takes over first.", { timeout: UI_MS });
  await expect(leave.getByTestId("org-leave-confirm")).toBeDisabled();
  await shot(o.page, "organization-leave");
  await leave.getByTestId("org-leave-cancel").click();
  await expect(leave).toHaveCount(0);
  await row.getByTestId("org-member-menu").click();
  await o.page.getByTestId("org-member-remove").click();
  await expect(o.page.getByTestId("org-confirm-dialog")).toContainText("They lose access to its projects right away.");
  await shot(o.page, "member-remove");
  await o.page.getByTestId("org-confirm").click();
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await expect(o.page.getByTestId("toast-host")).toContainText(`${ayse.email} was removed from Globex.`);
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });

  // Her Mac says she is not in it any more, and lets her take it off the menu.
  panel = await openSettings(c.page, "org");
  await expect(panel.getByTestId("org-gone")).toContainText("Globex", { timeout: UI_MS });
  await shot(c.page, "no-longer-yours");
  await panel.getByTestId("org-gone-remove").click();
  await expect(panel.getByTestId("org-gone")).toHaveCount(0);
  await expect(workspaceButton(c.page)).toContainText("Personal");

  // Invited again, she joins and this time leaves on her own: a member needs nobody's help for that.
  await closeSettings(c.page);
  panel = await openSettings(o.page, "org");
  await panel.getByTestId("org-invite").click();
  await invite.getByTestId("org-invite-email").fill(ayse.email);
  await invite.getByTestId("org-invite-send").click();
  await expect(invite).toHaveCount(0, { timeout: UI_MS });
  panel = await openSettings(c.page, "org");
  await panel.getByTestId("org-invite-join").click();
  await consent.getByTestId("org-invite-accept").click();
  await expect(workspaceButton(c.page)).toHaveAttribute("data-workspace-id", teamId, { timeout: UI_MS });
  panel = await openSettings(c.page, "org");
  await panel.getByTestId("org-menu").click();
  await c.page.getByTestId("org-leave").click();
  await c.page.getByTestId("org-leave-dialog").getByTestId("org-leave-confirm").click();
  await expect(c.page.getByTestId("toast-host")).toContainText("You left Globex.", { timeout: UI_MS });
  await expect(panel.getByTestId("org-none")).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("org-gone")).toHaveCount(0);
  await expect(workspaceButton(c.page)).toContainText("Personal");
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });
});
