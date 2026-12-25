// Settings › Organization (UI v2): invite → consent →
// accept → the invitee reaches only the granted project, read-only, on the team's host. Against the
// real auth Worker's teams routes (the fake issuer forwards `/cloud/teams…` and `/cloud/invites…` to
// the Worker's own `handle`, `helpers/fake-teams.ts`).
//
// Rig: H is the team's host (remote access on, two projects; the Worker knows its id as the team's
// cloud host), O is the owner's Mac paired with H, C is Ayşe's Mac. The owner invites from O's
// Settings with nothing seeded: the dialog offers H's projects, read over O's link. Ayşe accepts on
// C's consent screen. The roster the Worker then gives H's heartbeat is applied to H the way a team
// host's roster sync applies it (`team-roster.ts`: the account by its Worker id, `SetGrants` with the
// member's projects and permissions); a device of Ayşe's then connects to H.
//
// How this can fail (written before the test):
// - the invite dialog offers no project for a new organization (only projects some grant named);
// - the invite does not reach the Worker with the role and only the project chosen;
// - the consent screen does not say plainly what a Viewer may and may not do for that project;
// - accepting gives more than reading, or more projects than chosen;
// - on the host, the viewer sees the other project, or can send a message;
// - a Viewer is offered member management; Withdraw runs without asking, or leaves the invite pending.
import { openCreateOrganization, workspaceButton } from "./helpers/workspace-menu";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { rawRpc } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, pair, type PairingAuth, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { addProjectRpc, closeSettings, createThread, openSettings } from "./helpers/phase9";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { makeDevice } from "./helpers/remote-signer";
import { target } from "./helpers/target";

test.skip(target() === "packaged", "the packaged app ignores test switches (loopback bind, capture browser)");

const SHOTS = join(import.meta.dirname, "artifacts", "settings-organization");
const DB_FILE = "aftermath.db";

type WorkspaceView = { projects: { project: { id: string; name: string } }[] };

let instances: Instance[] = [];
let sessions: RemoteSession[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
const scratch: string[] = [];

test.afterEach(async () => {
  for (const s of sessions) s.close();
  sessions = [];
  await disposeInstances(instances);
  instances = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

const localValue = async <T>(page: Page, tag: string, payload: unknown): Promise<T> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${tag} failed: ${exit.tag}`);
  return exit.value as T;
};

const ok = <T>(exit: RemoteExit, label: string): T => {
  if (!exit.ok) throw new Error(`${label}: ${exit.tag} ${JSON.stringify(exit.error)}`);
  return exit.value as T;
};

/**
 * A team member's account on the host as a team host's admission makes it (`google_sub`: the
 * member's Worker id; `team_member`: the roster governs it), with one paired device of theirs.
 */
const seedTeamMemberDevice = (host: Instance, sub: string, name: string, device: { deviceId: string; devicePub: string }): string => {
  const db = new DatabaseSync(join(host.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const accountId = `acct-${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare("INSERT INTO remote_accounts (id, kind, name, verified, created_at, google_sub, team_member) VALUES (?, 'person', ?, 1, ?, ?, 1)").run(accountId, name, now, sub);
    db.prepare("INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, ?, ?, ?, 'mac')").run(device.deviceId, accountId, "Ayşe's Mac", device.devicePub, now);
    return accountId;
  } finally {
    db.close();
  }
};

const messagesIn = (host: Instance, threadId: string): number => {
  const db = new DatabaseSync(join(host.dataDir, DB_FILE), { readOnly: true });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId) as { n: number }).n;
  } finally {
    db.close();
  }
};

test("settings-org-invite-consent-accept-viewer-granted-project-only", async () => {
  test.setTimeout(360_000);
  mkdirSync(SHOTS, { recursive: true });
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const auth: PairingAuth = { issuer, browser };
  const teams = issuer.teams!;
  const owner = FAKE_ACCOUNTS.owner;
  const ayse = FAKE_ACCOUNTS.ayse;
  const stranger = FAKE_ACCOUNTS.stranger;
  const env = {
    ...accountEnv(issuer),
    AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
    AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
  };

  // H: the team's host, with two projects. O: the owner's Mac. C: Ayşe's Mac.
  const h = await launchInstance("A", { env });
  instances.push(h);
  const o = await launchInstance("B", { env });
  instances.push(o);
  const c = await launchInstance("C", { env });
  instances.push(c);
  await signInAccount(auth, h, "owner");
  await signInAccount(auth, o, "owner");
  await signInAccount(auth, c, "ayse");
  const address = await turnOn(h);
  const first = ((await streamValues(h.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView).projects[0]!.project;
  const betaRepo = makeBoardRepo();
  scratch.push(dirname(betaRepo));
  const beta = await addProjectRpc(h.page, betaRepo);
  const alpha = first.id;
  await pair(auth, h, o, address, "owner", []);

  // The organization (made by the "Create an organization" flow) owns H; nothing else is seeded:
  // no grant and no invite names a project yet.
  const created = (await (await teams.api(owner.sub, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } };
  const teamId = created.team.teamId;
  const controlToken = await teams.addTeamHost(teamId, address.hostId, owner.sub);
  issuer.setCloudHost("owner", { hostId: address.hostId, name: "Team box", state: "running", stateDetail: null, limitsReached: [], owner: { kind: "team", id: teamId } });

  // The owner's Settings › Organization on O.
  let panel = await openSettings(o.page, "org");
  const orgO = panel.getByTestId("settings-org");
  await expect(orgO.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });
  await expect(orgO.getByTestId("org-line")).toHaveText("1 member · you are an owner");
  const me = orgO.locator(`[data-testid="org-member"][data-email="${owner.email}"]`);
  await expect(me).toContainText(`${owner.email} (you)`);
  await expect(me.getByTestId("org-member-projects")).toHaveText("Every project");

  // Invite Ayşe as a Viewer of the first project: the dialog offers H's two projects, read from H.
  const invite = async (email: string, role: "viewer" | "member", projectId: string) => {
    await orgO.getByTestId("org-invite").click();
    const dialog = o.page.getByTestId("org-invite-dialog");
    await expect(dialog).toBeVisible({ timeout: UI_MS });
    await expect(dialog.getByTestId("org-invite-project")).toHaveCount(2, { timeout: 20_000 });
    await expect(dialog.locator(`[data-testid="org-invite-project"][data-project="${alpha}"]`)).toContainText(first.name);
    await expect(dialog.locator(`[data-testid="org-invite-project"][data-project="${beta}"]`)).toBeVisible();
    await expect(dialog.getByTestId("org-invite-unreachable")).toHaveCount(0);
    await dialog.getByTestId("org-invite-email").fill(email);
    await dialog.getByTestId("org-invite-role").click();
    await o.page.getByTestId(`org-invite-role-${role}`).click();
    await dialog.locator(`[data-testid="org-invite-project"][data-project="${projectId}"] [role="switch"]`).click();
    await o.page.screenshot({ path: join(SHOTS, `owner-invite-${role}.png`) });
    await dialog.getByTestId("org-invite-send").click();
    await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  };
  await invite(ayse.email, "viewer", alpha);
  const invited = orgO.locator(`[data-testid="org-invited"][data-email="${ayse.email}"]`);
  await expect(invited.getByTestId("org-invited-role")).toHaveText("Viewer", { timeout: UI_MS });
  await expect(invited).toContainText(first.name);
  // The email says what accepting allows, for the chosen project only.
  const email = teams.mail.find((m) => m.to === ayse.email);
  expect(email?.text).toContain(`Read cards, their results and shared threads in: ${first.name}`);
  // A second invite (to withdraw later), for the other project.
  await invite(stranger.email, "member", beta);
  await expect(orgO.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`)).toBeVisible({ timeout: UI_MS });
  await o.page.screenshot({ path: join(SHOTS, "owner-members.png") });
  await closeSettings(o.page);

  // Ayşe's consent screen on C: what a Viewer may and may not do, then Accept.
  panel = await openSettings(c.page, "org");
  const orgC = panel.getByTestId("settings-org");
  // The invitation says who sent it; Join shows what joining allows before anything happens.
  const invitation = orgC.getByTestId("org-invite");
  await expect(invitation).toContainText("Acme", { timeout: UI_MS });
  await expect(invitation).toContainText(`Invited by ${owner.email}`);
  await invitation.getByTestId("org-invite-join").click();
  const consent = c.page.getByTestId("org-invite-consent");
  await expect(consent).toBeVisible({ timeout: UI_MS });
  await expect(consent).toContainText("Join Acme?");
  await expect(consent).toContainText(`You join as Viewer, invited by ${owner.email}`);
  await expect(consent.getByTestId("org-consent-allows")).toContainText(`Read cards, their results and shared threads in: ${first.name}`);
  await expect(consent.getByTestId("org-consent-denies")).toContainText("Run commands, change files or use connected accounts");
  await expect(consent.getByTestId("org-consent-denies")).toContainText("See projects you were not given");
  // Nothing is shared before she accepts.
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });
  await c.page.screenshot({ path: join(SHOTS, "invitee-consent.png") });
  await consent.getByTestId("org-invite-accept").click();

  // A member now: a Viewer of that one project, offered no member management.
  await expect(consent).toHaveCount(0, { timeout: UI_MS });
  await expect(orgC.getByTestId("org-invite")).toHaveCount(0, { timeout: UI_MS });
  // Joining brings the organization to the workspace menu and opens it.
  await expect(workspaceButton(c.page)).toHaveAttribute("data-workspace-id", teamId, { timeout: UI_MS });
  await expect(orgC.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });
  await expect(orgC.getByTestId("org-line")).toContainText("you are a viewer");
  const herself = orgC.locator(`[data-testid="org-member"][data-email="${ayse.email}"]`);
  await expect(herself).toHaveAttribute("data-role", "viewer");
  await expect(herself.getByTestId("org-member-projects")).toHaveText(first.name);
  await expect(orgC.getByTestId("org-invite")).toHaveCount(0);
  await expect(orgC.getByTestId("org-member-role")).toHaveCount(0);
  await c.page.screenshot({ path: join(SHOTS, "invitee-member.png") });

  // The roster H's heartbeat is given: Ayşe reads the first project, nothing else.
  const roster = await teams.roster(controlToken);
  const row = roster.find((m) => m.accountId === ayse.sub);
  expect(row).toEqual({ accountId: ayse.sub, role: "viewer", permissions: ["project.read"], projects: [alpha] });

  // H applies it as a team host's roster sync does; then a device of Ayşe's connects to H.
  const device = makeDevice();
  const hostAccount = seedTeamMemberDevice(h, ayse.sub, ayse.name, device);
  await localValue(h.page, "SetGrants", { accountId: hostAccount, projectIds: row!.projects ?? [], permissions: row!.permissions });
  const ownersChat = await createThread(h.page, alpha, "the owner's chat");
  const s = await remoteSession({ port: address.port, hostId: address.hostId, device });
  sessions.push(s);
  // She sees only the granted project...
  const seen = ok<WorkspaceView>(await s.call("WatchWorkspace", {}), "Ayşe's WatchWorkspace");
  expect(seen.projects.map((p) => p.project.id)).toEqual([alpha]);
  ok(await s.call("WatchBoard", { projectId: alpha }), "Ayşe reads the board");
  // ...and, a Viewer, cannot send a message in it (refused as if the chat did not exist).
  const sent = await s.call("SendMessage", { threadId: ownersChat.id, text: "hello from a viewer" });
  expect(sent.ok, "a viewer's SendMessage is refused").toBe(false);
  if (!sent.ok) expect(sent.tag).toBe("NotFound");
  expect(messagesIn(h, ownersChat.id)).toBe(0);
  // The other project is out of reach.
  const other = await s.call("WatchBoard", { projectId: beta });
  expect(other.ok, "the project she was not given").toBe(false);

  // The owner sees her as a Viewer member and withdraws the other invite.
  panel = await openSettings(o.page, "org");
  const orgO2 = panel.getByTestId("settings-org");
  const member = orgO2.locator(`[data-testid="org-member"][data-email="${ayse.email}"]`);
  await expect(member).toHaveAttribute("data-role", "viewer", { timeout: UI_MS });
  await expect(member.getByTestId("org-member-projects")).toHaveText(first.name);
  await orgO2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`).getByTestId("org-invite-withdraw").click();
  // Withdrawing takes access away: it asks first, naming the invite; Cancel changes nothing.
  const confirm = o.page.getByTestId("org-confirm-dialog");
  await expect(confirm).toContainText(`Withdraw the invite to ${stranger.email}?`, { timeout: UI_MS });
  await confirm.getByTestId("org-confirm-cancel").click();
  await expect(confirm).toHaveCount(0, { timeout: UI_MS });
  await expect(orgO2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`)).toBeVisible();
  expect(teams.sqlite.prepare("SELECT status FROM team_invites WHERE team_id = ? AND email = ?").get(teamId, stranger.email)).toEqual({ status: "pending" });
  // Confirmed: Withdraw removes it.
  await orgO2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`).getByTestId("org-invite-withdraw").click();
  await o.page.getByTestId("org-confirm-dialog").getByTestId("org-confirm").click();
  await expect(orgO2.locator(`[data-testid="org-invited"][data-email="${stranger.email}"]`)).toHaveCount(0, { timeout: UI_MS });
  expect(teams.sqlite.prepare("SELECT status FROM team_invites WHERE team_id = ? AND email = ?").get(teamId, stranger.email)).toEqual({ status: "withdrawn" });
  await expect(orgO2.getByTestId("org-line")).toHaveText("2 members · you are an owner");
  await o.page.screenshot({ path: join(SHOTS, "owner-after.png") });
});

// P8c: the organization's logo and its invite link, against the real Worker routes.
//
// How this can fail (written before the test):
// - the logo is not stored in the cloud, or not shown in Settings and on the workspace tile;
// - an SVG or a file that is not an image is uploaded;
// - the invite link does not say its role and expiry, or Copy link has no link;
// - a person joins without seeing what joining allows, or with more than a Member's permissions;
// - a turned-off link still works.
const LOGO_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMOIQkYi0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcesCiciKcA8YUAAAAASUVORK5CYII=",
  "base64",
);

test("settings-org-logo-and-invite-link-join", async () => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const auth: PairingAuth = { issuer, browser };
  const teams = issuer.teams!;
  const owner = FAKE_ACCOUNTS.owner;
  const ayse = FAKE_ACCOUNTS.ayse;
  const env = accountEnv(issuer);
  const o = await launchInstance("B", { env });
  instances.push(o);
  const c = await launchInstance("C", { env });
  instances.push(c);
  await signInAccount(auth, o, "owner");
  await signInAccount(auth, c, "ayse");
  const created = (await (await teams.api(owner.sub, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } };
  const teamId = created.team.teamId;

  // The owner's Mac knows the organization as a workspace too (same id), and shows it: the header's tile can show the logo.
  await o.page.evaluate((id) => {
    window.localStorage.setItem("aftermath.workspaces", JSON.stringify({ organizations: [{ id, name: "Acme", members: 1 }], current: id, boards: {} }));
  }, teamId);
  await o.page.reload();
  await expect(workspaceButton(o.page)).toHaveAttribute("data-workspace-id", teamId, { timeout: UI_MS });
  await expect(workspaceButton(o.page).getByTestId("workspace-logo")).toHaveCount(0);

  let panel = await openSettings(o.page, "org");
  const orgO = panel.getByTestId("settings-org");
  await expect(orgO.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });

  // An SVG is refused before anything is sent.
  await orgO.getByTestId("org-logo-file").setInputFiles({ name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") });
  await expect(orgO.getByTestId("org-logo-hint")).toHaveText("Pick a PNG, JPEG, WebP or GIF image.");
  expect(teams.sqlite.prepare("SELECT logo_type FROM teams WHERE id = ?").get(teamId)).toEqual({ logo_type: null });

  // A PNG is scaled, checked and stored in the cloud; Settings and the workspace tile show it.
  await orgO.getByTestId("org-logo-file").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: LOGO_PNG });
  await expect(orgO.getByTestId("org-tile")).toHaveAttribute("data-logo", "true", { timeout: UI_MS });
  const stored = teams.sqlite.prepare("SELECT logo_type, length(logo_data) AS n FROM teams WHERE id = ?").get(teamId) as { logo_type: string; n: number };
  expect(stored.logo_type).toMatch(/^image\/(png|webp|jpeg)$/);
  expect(stored.n).toBeGreaterThan(0);
  expect(stored.n).toBeLessThanOrEqual(Math.ceil((64 * 1024) / 3) * 4);
  await expect(workspaceButton(o.page).getByTestId("workspace-logo")).toBeVisible({ timeout: UI_MS });

  // The invite link: Member, 7 days.
  const linkRow = orgO.getByTestId("org-invite-link");
  await expect(linkRow).toHaveAttribute("data-state", "none");
  await linkRow.getByTestId("org-invite-link-create").click();
  await expect(linkRow).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  await expect(linkRow.getByTestId("org-invite-link-line")).toHaveText("Joins as a Member · expires in 7 days");
  const url = (await linkRow.getByTestId("org-invite-link-copy").getAttribute("data-url"))!;
  expect(url).toMatch(/\/join\/l-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  // The link's secret is in no column of the Worker's database.
  expect(JSON.stringify(teams.sqlite.prepare("SELECT * FROM team_invite_links").all())).not.toContain(url.split(".").at(-1)!);
  await o.page.screenshot({ path: join(SHOTS, "owner-logo-invite-link.png") });
  await closeSettings(o.page);

  // Ayşe pastes the link: she sees what joining allows, then joins as a Member, with no projects.
  panel = await openSettings(c.page, "org");
  const orgC = panel.getByTestId("settings-org");
  await expect(orgC.getByTestId("org-none")).toBeVisible({ timeout: UI_MS });
  const joinBox = orgC.getByTestId("org-join-link");
  await joinBox.getByTestId("org-join-link-input").fill(url);
  await joinBox.getByTestId("org-join-link-continue").click();
  const preview = joinBox.getByTestId("org-join-link-preview");
  await expect(preview).toContainText("Join Acme as Member", { timeout: UI_MS });
  await expect(preview.getByTestId("org-join-link-allows")).not.toBeEmpty();
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });
  await c.page.screenshot({ path: join(SHOTS, "join-link-preview.png") });
  await preview.getByTestId("org-join-link-join").click();
  await expect(orgC.getByTestId("org-name")).toHaveText("Acme", { timeout: UI_MS });
  await expect(orgC.getByTestId("org-line")).toContainText("you are a member");
  await expect(orgC.getByTestId("org-tile")).toHaveAttribute("data-logo", "true");
  // A Member manages no one: no logo upload, no invite link.
  await expect(orgC.getByTestId("org-logo-upload")).toHaveCount(0);
  await expect(orgC.getByTestId("org-invite-link")).toHaveCount(0);
  expect(teams.sqlite.prepare("SELECT permissions FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ permissions: "project.read project.write" });
  await closeSettings(c.page);

  // The owner sees it used once, then turns it off: the link joins nobody any more.
  panel = await openSettings(o.page, "org");
  const linkAgain = panel.getByTestId("settings-org").getByTestId("org-invite-link");
  await expect(linkAgain.getByTestId("org-invite-link-line")).toHaveText("Joins as a Member · expires in 7 days · used once", { timeout: UI_MS });
  await linkAgain.getByTestId("org-invite-link-revoke").click();
  await expect(linkAgain).toHaveAttribute("data-state", "none", { timeout: UI_MS });
  const stranger = FAKE_ACCOUNTS.stranger;
  const token = url.split("/join/")[1]!;
  expect((await teams.api(stranger.sub, `/cloud/invites/link/${token}/accept`, "POST")).status).toBe(410);
});

// UI v3 P8e: Create an organization makes it in the cloud, and `aftermath://join/<token>` joins
// only after the person sees what joining gives and clicks Join.
//
// How this can fail (written before the test):
// - the dialog makes the organization on this Mac only (no cloud team, so no invite link);
// - the workspace is not linked to the cloud id (Settings › Organization does not find it);
// - the logo, the invite link (make, copy, turn off) or the email invites never reach the cloud;
// - a deep link joins without the person's Join, or before they signed in;
// - the sheet does not say the organization, its logo, the role or the expiry;
// - another `aftermath://` link, a mis-shaped join link or a turned-off link does anything but say so;
// - a link that comes through the second-instance path (Windows, Linux) is not handled.
test("settings-org-create-in-cloud-then-deep-link-join", async () => {
  test.setTimeout(300_000);
  mkdirSync(SHOTS, { recursive: true });
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const auth: PairingAuth = { issuer, browser };
  const teams = issuer.teams!;
  const owner = FAKE_ACCOUNTS.owner;
  const ayse = FAKE_ACCOUNTS.ayse;
  const env = accountEnv(issuer);
  const o = await launchInstance("B", { env });
  instances.push(o);
  const c = await launchInstance("C", { env });
  instances.push(c);
  await signInAccount(auth, o, "owner");
  const board = ((await streamValues(o.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView).projects[0]!.project.id;

  // 1 · Name, with a logo: Continue makes the organization in the cloud, owned by this account.
  const dialog = await openCreateOrganization(o.page);
  await dialog.getByTestId("create-org-name").fill("Initech");
  await dialog.getByTestId("create-org-logo-file").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: LOGO_PNG });
  await expect(dialog.getByTestId("create-org-tile")).toHaveAttribute("data-logo", "true", { timeout: UI_MS });
  await dialog.getByTestId("create-org-next").click();
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "2", { timeout: UI_MS });
  const team = teams.sqlite.prepare("SELECT id, name, logo_type FROM teams WHERE name = 'Initech'").get() as { id: string; name: string; logo_type: string | null };
  expect(team.logo_type).toMatch(/^image\//);
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND account_id = ?").get(team.id, owner.sub)).toEqual({ n: 1 });
  // This Mac's workspace is the cloud organization's, by id.
  await expect
    .poll(() => o.page.evaluate(() => (JSON.parse(window.localStorage.getItem("aftermath.workspaces") ?? "{}") as { organizations?: { id: string }[] }).organizations?.map((w) => w.id) ?? []), { timeout: UI_MS })
    .toContain(team.id);
  // Made: there is no going back to rename it.
  await expect(dialog.getByTestId("create-org-back")).toHaveCount(0);

  // 2 · Invite: the invite link (Settings' own controls) is made, turned off and made again; an email invite goes out.
  const linkRow = dialog.getByTestId("org-invite-link");
  await expect(linkRow).toHaveAttribute("data-state", "none", { timeout: UI_MS });
  await linkRow.getByTestId("org-invite-link-create").click();
  await expect(linkRow).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  const first = (await linkRow.getByTestId("org-invite-link-copy").getAttribute("data-url"))!;
  await linkRow.getByTestId("org-invite-link-revoke").click();
  await expect(linkRow).toHaveAttribute("data-state", "none", { timeout: UI_MS });
  await linkRow.getByTestId("org-invite-link-create").click();
  await expect(linkRow).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  await expect(linkRow.getByTestId("org-invite-link-line")).toHaveText("Joins as a Member · expires in 7 days");
  const url = (await linkRow.getByTestId("org-invite-link-copy").getAttribute("data-url"))!;
  expect(url).not.toBe(first);
  const token = url.split("/join/")[1]!;
  await dialog.getByTestId("create-org-invite-input").fill("mert@initech.dev");
  await dialog.getByTestId("create-org-invite-add").click();
  await o.page.screenshot({ path: join(SHOTS, "create-org-invite-step.png") });
  await dialog.getByTestId("create-org-next").click();
  await expect(dialog.getByTestId("create-org-step")).toHaveAttribute("data-step", "3", { timeout: UI_MS });
  expect(teams.mail.filter((m) => m.to === "mert@initech.dev")).toHaveLength(1);
  expect(teams.sqlite.prepare("SELECT status FROM team_invites WHERE team_id = ? AND email = 'mert@initech.dev'").get(team.id)).toEqual({ status: "pending" });
  await dialog.getByTestId("create-org-skip").click();

  // 4 · The board moves in and Initech is current.
  await expect(dialog.getByTestId("create-org-summary")).toContainText("1 person invited", { timeout: UI_MS });
  await expect(dialog.locator(`[data-testid="create-org-board"][data-board-id="${board}"]`)).toHaveAttribute("aria-checked", "true");
  await dialog.getByTestId("create-org-open").click();
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  await expect(workspaceButton(o.page)).toHaveAttribute("data-workspace-id", team.id, { timeout: UI_MS });
  await expect(workspaceButton(o.page).getByTestId("workspace-logo")).toBeVisible();
  const stored = await o.page.evaluate(() => JSON.parse(window.localStorage.getItem("aftermath.workspaces") ?? "{}") as { boards: Record<string, string> });
  expect(stored.boards[board]).toBe(team.id);
  const panel = await openSettings(o.page, "org");
  await expect(panel.getByTestId("settings-org").getByTestId("org-name")).toHaveText("Initech", { timeout: UI_MS });
  await expect(panel.getByTestId("org-switch")).toHaveText(/Switch to Personal/);
  await closeSettings(o.page);

  // Ayşe's Mac, signed out: links arrive the way macOS hands them over (`open-url`).
  const openUrl = (url: string) => c.app.evaluate(({ app }, link) => void app.emit("open-url", { preventDefault: () => undefined }, link), url);
  // Another path, and a join link that is not one: a notice each, nothing else.
  await openUrl("aftermath://pair?v=2&h=x");
  await expect(c.page.getByTestId("board-notice").filter({ hasText: "Aftermath can't open that link" })).toBeVisible({ timeout: UI_MS });
  await openUrl("aftermath://join/not-a-token");
  await expect(c.page.getByTestId("board-notice").filter({ hasText: "That invite link isn't valid" })).toBeVisible({ timeout: UI_MS });
  await expect(c.page.getByTestId("app-link-join")).toHaveCount(0);

  // The real link: signed out, the sheet asks for a sign-in first; Sign in opens Settings › Accounts.
  await openUrl(`aftermath://join/${token}`);
  const sheet = c.page.getByTestId("app-link-join");
  await expect(sheet).toHaveAttribute("data-phase", "sign-in", { timeout: UI_MS });
  await sheet.getByTestId("app-link-join-sign-in").click();
  await expect(c.page.locator('[data-testid="settings-panel"][data-state="ready"]')).toHaveAttribute("data-tab", "accounts", { timeout: UI_MS });
  await closeSettings(c.page);
  await expect(sheet).toHaveCount(0);
  await signInAccount(auth, c, "ayse");

  // Signed in, it carries on: the organization, its logo, the role and the expiry. Nothing joined yet.
  await expect(sheet).toHaveAttribute("data-phase", "preview", { timeout: UI_MS });
  await expect(sheet.getByTestId("app-link-join-name")).toHaveText("Join Initech?");
  await expect(sheet.getByTestId("app-link-join-logo")).toHaveAttribute("data-logo", "true");
  await expect(sheet.getByTestId("app-link-join-line")).toHaveText("You join as a Member · expires in 7 days");
  await expect(sheet.getByTestId("app-link-join-allows")).not.toBeEmpty();
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });
  await c.page.screenshot({ path: join(SHOTS, "deep-link-join-sheet.png") });
  // Cancel joins nobody.
  await sheet.getByTestId("app-link-join-cancel").click();
  await expect(sheet).toHaveCount(0);
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE account_id = ?").get(ayse.sub)).toEqual({ n: 0 });

  // Windows and Linux hand a running app the link through the second instance's argv.
  await c.app.evaluate(({ app }, link) => void app.emit("second-instance", {}, ["/Applications/Aftermath", link], "/"), `aftermath://join/${token}`);
  await expect(sheet).toHaveAttribute("data-phase", "preview", { timeout: UI_MS });
  await sheet.getByTestId("app-link-join-confirm").click();
  await expect(sheet).toHaveCount(0, { timeout: UI_MS });
  expect(teams.sqlite.prepare("SELECT permissions FROM team_members WHERE team_id = ? AND account_id = ?").get(team.id, ayse.sub)).toEqual({ permissions: "project.read project.write" });
  await expect(c.page.getByTestId("board-notice").filter({ hasText: "You joined Initech." })).toBeVisible({ timeout: UI_MS });
  await expect(workspaceButton(c.page)).toHaveAttribute("data-workspace-id", team.id, { timeout: UI_MS });

  // The owner turns the link off: opening it again says it can't be used. The link comes while no
  // app page listens (as on a cold launch): it waits, and the page takes it when it loads.
  await teams.api(owner.sub, `/cloud/teams/${team.id}/invite-link`, "DELETE");
  await c.app.evaluate(async ({ app, BrowserWindow }, link) => {
    const w = BrowserWindow.getAllWindows()[0]!;
    const appPage = w.webContents.getURL();
    await w.loadURL("about:blank");
    app.emit("open-url", { preventDefault: () => undefined }, link);
    await w.loadURL(appPage);
  }, `aftermath://join/${token}`);
  await expect(sheet).toHaveAttribute("data-phase", "error", { timeout: UI_MS });
  await expect(sheet.getByTestId("app-link-join-error")).toHaveAttribute("data-invalid", "true");
  await sheet.getByTestId("app-link-join-close").click();
  await expect(sheet).toHaveCount(0);
});

// P8e: an organization made on this Mac before organizations lived in the cloud moves there from
// Settings › Organization, boards and all, and then takes invites.
test("settings-org-move-local-organization-to-cloud", async () => {
  test.setTimeout(180_000);
  issuer = await startFakeIssuer({ teams: true });
  browser = await captureBrowser();
  const auth: PairingAuth = { issuer, browser };
  const teams = issuer.teams!;
  const o = await launchInstance("B", { env: accountEnv(issuer) });
  instances.push(o);
  await signInAccount(auth, o, "owner");
  const board = ((await streamValues(o.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView).projects[0]!.project.id;
  await o.page.evaluate((b) => {
    window.localStorage.setItem("aftermath.workspaces", JSON.stringify({ organizations: [{ id: "local-globex", name: "Globex", members: 1 }], current: "local-globex", boards: { [b]: "local-globex" } }));
  }, board);
  await o.page.reload();
  const panel = await openSettings(o.page, "org");
  const org = panel.getByTestId("settings-org");
  const local = org.getByTestId("org-local-only").locator('[data-testid="org-local"][data-workspace-id="local-globex"]');
  await expect(local).toBeVisible({ timeout: UI_MS });
  await local.getByTestId("org-move-to-cloud").click();
  await expect(org.getByTestId("org-name")).toHaveText("Globex", { timeout: UI_MS });
  await expect(org.getByTestId("org-local-only")).toHaveCount(0);
  const team = teams.sqlite.prepare("SELECT id FROM teams WHERE name = 'Globex'").get() as { id: string };
  const stored = await o.page.evaluate(() => JSON.parse(window.localStorage.getItem("aftermath.workspaces") ?? "{}") as { current: string; boards: Record<string, string> });
  expect(stored.current).toBe(team.id);
  expect(stored.boards[board]).toBe(team.id);
  // Now the invite link can be made for it.
  await org.getByTestId("org-invite-link").getByTestId("org-invite-link-create").click();
  await expect(org.getByTestId("org-invite-link")).toHaveAttribute("data-state", "live", { timeout: UI_MS });
});
