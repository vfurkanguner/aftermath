// Settings › Organization (UI v2, docs/design/ui-v2/V2SettingsOrg.dc.html): invite → consent →
// accept, through the apps, against the real auth Worker's teams routes (the fake issuer forwards
// `/cloud/teams…` and `/cloud/invites…` to the Worker's own `handle`, `helpers/fake-teams.ts`).
//
// How this can fail (written before the test):
// - the owner's Invite does not reach the Worker with the role and only the projects chosen;
// - the invitee sees no consent screen, or it does not say plainly what a Viewer may and may not do
//   (no running commands, no changing files) for the project given;
// - accepting makes the invitee a member of more projects than given, or with more than reading;
// - a Viewer is offered member management (Invite, role changes);
// - Withdraw leaves the invite pending.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";
import { closeSettings, openSettings } from "./helpers/phase9";
import { target } from "./helpers/target";

test.skip(target() === "packaged", "the packaged app ignores test switches (the capture browser stands in for the system one)");

const SHOTS = join(import.meta.dirname, "artifacts", "settings-organization");
const HOST = "c-e2e-team-host";
const WEB = { hostId: HOST, projectId: "web", name: "Web app" };
const API = { hostId: HOST, projectId: "api", name: "API" };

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

test("settings-org-invite-consent-accept-viewer-granted-project-only", async () => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const teams = issuer.teams!;
  const owner = FAKE_ACCOUNTS.owner;
  const ayse = FAKE_ACCOUNTS.ayse;
  const stranger = FAKE_ACCOUNTS.stranger;

  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  const b = await launchInstance("B", { env: accountEnv(issuer) });
  instances.push(b);
  await signInAccount({ issuer, browser }, a, "owner");
  await signInAccount({ issuer, browser }, b, "ayse");

  // The organization and its machine exist (creating one is the "Create an organization" flow);
  // an earlier invite named both of the machine's projects, so the team knows them.
  const created = (await (await teams.api(owner.sub, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } };
  const teamId = created.team.teamId;
  teams.addTeamHost(teamId, HOST, owner.sub);
  expect((await teams.api(owner.sub, `/cloud/teams/${teamId}/invites`, "POST", { email: stranger.email, role: "member", projects: [WEB, API] })).status).toBe(201);

  // The owner's Settings › Organization: the organization, the owner (you), the earlier invite.
  let panel = await openSettings(a.page, "org");
  const orgA = panel.getByTestId("settings-org");
  await expect(orgA.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });
  await expect(orgA.getByTestId("org-line")).toHaveText("1 member · 1 invited · you are an owner");
  const me = orgA.locator(`[data-testid="org-member"][data-email="${owner.email}"]`);
  await expect(me).toContainText(`${owner.email} (you)`);
  await expect(me.getByTestId("org-member-projects")).toHaveText("Every project");
  await expect(orgA.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`)).toBeVisible();

  // Invite Ayşe as a Viewer of the Web app only.
  await orgA.getByTestId("org-invite").click();
  const dialog = a.page.getByTestId("org-invite-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("org-invite-email").fill(ayse.email);
  await dialog.getByTestId("org-invite-role").click();
  await a.page.getByTestId("org-invite-role-viewer").click();
  await expect(dialog.getByTestId("org-invite-project")).toHaveCount(2);
  await dialog.locator('[data-testid="org-invite-project"][data-project="web"] [role="switch"]').click();
  await a.page.screenshot({ path: join(SHOTS, "owner-invite-dialog.png") });
  await dialog.getByTestId("org-invite-send").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  const invited = orgA.locator(`[data-testid="org-invited"][data-email="${ayse.email}"]`);
  await expect(invited.getByTestId("org-invited-role")).toHaveText("Viewer", { timeout: UI_MS });
  await expect(invited).toContainText("Web app");
  // The email says what accepting allows, for the chosen project only.
  const email = teams.mail.find((m) => m.to === ayse.email);
  expect(email?.text).toContain("Read chats, cards and their results in: Web app");
  expect(email?.text).not.toContain("API");
  await a.page.screenshot({ path: join(SHOTS, "owner-members.png") });
  await closeSettings(a.page);

  // Ayşe's consent screen: what a Viewer may and may not do, then Accept.
  panel = await openSettings(b.page, "org");
  const orgB = panel.getByTestId("settings-org");
  const consent = orgB.getByTestId("org-invite-consent");
  await expect(consent).toBeVisible({ timeout: UI_MS });
  await expect(consent).toContainText("Invitation to Acme");
  await expect(consent).toContainText(`${owner.email} invited you as Viewer`);
  await expect(consent.getByTestId("org-consent-allows")).toHaveText(/Read chats, cards and their results in: Web app/);
  await expect(consent.getByTestId("org-consent-allows")).not.toContainText("API");
  await expect(consent.getByTestId("org-consent-denies")).toContainText("Run commands, change files or use connected accounts");
  await expect(consent.getByTestId("org-consent-denies")).toContainText("See projects you were not given");
  // Nothing is shared before she accepts.
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });
  await b.page.screenshot({ path: join(SHOTS, "invitee-consent.png") });
  await consent.getByTestId("org-invite-accept").click();

  // A member now: a Viewer of the Web app alone, offered no member management.
  await expect(orgB.getByTestId("org-invite-consent")).toHaveCount(0, { timeout: UI_MS });
  await expect(orgB.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });
  await expect(orgB.getByTestId("org-line")).toContainText("you are a viewer");
  const herself = orgB.locator(`[data-testid="org-member"][data-email="${ayse.email}"]`);
  await expect(herself).toHaveAttribute("data-role", "viewer");
  await expect(herself.getByTestId("org-member-projects")).toHaveText("Web app");
  await expect(orgB.getByTestId("org-invite")).toHaveCount(0);
  await expect(orgB.getByTestId("org-member-role")).toHaveCount(0);
  await b.page.screenshot({ path: join(SHOTS, "invitee-member.png") });
  // What the team's hosts admit her with (the roster): reading, the Web app only. A host refuses a
  // reader's SendMessage (`projectPermissionFor`, phase-14-access › access-grant-permissions-viewer-member-board).
  expect(teams.sqlite.prepare("SELECT permissions FROM team_members WHERE team_id = ? AND account_id = ?").get(teamId, ayse.sub)).toEqual({ permissions: "project.read" });
  expect(teams.sqlite.prepare("SELECT project_id FROM team_grants WHERE team_id = ? AND account_id = ? ORDER BY project_id").all(teamId, ayse.sub)).toEqual([{ project_id: "web" }]);

  // The owner sees her as a Viewer member and withdraws the earlier invite.
  panel = await openSettings(a.page, "org");
  const orgA2 = panel.getByTestId("settings-org");
  const member = orgA2.locator(`[data-testid="org-member"][data-email="${ayse.email}"]`);
  await expect(member).toHaveAttribute("data-role", "viewer", { timeout: UI_MS });
  await expect(member.getByTestId("org-member-projects")).toHaveText("Web app");
  await orgA2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`).getByTestId("org-invite-withdraw").click();
  await expect(orgA2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`)).toHaveCount(0, { timeout: UI_MS });
  expect(teams.sqlite.prepare("SELECT status FROM team_invites WHERE team_id = ? AND email = ?").get(teamId, stranger.email)).toEqual({ status: "withdrawn" });
  await expect(orgA2.getByTestId("org-line")).toHaveText("2 members · you are an owner");
  await a.page.screenshot({ path: join(SHOTS, "owner-after.png") });
});
