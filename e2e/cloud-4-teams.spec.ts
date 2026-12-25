// Cloud 4: teams end to end over real HTTP. The auth Worker's own code (`handle`) serves a loopback
// server on an in-memory SQLite database with the real migrations (0003 included), the real Hetzner
// adapter in front of the fake Hetzner API (no network), and a fake `send_email` binding that keeps
// what would be sent. Requests go over HTTP as the desktop app sends them; heartbeats as a team's
// cloud host sends them (with the control token its first boot was given): the heartbeat answer is
// the roster the host admits members from and fills its access table with.
//
// How this can fail (written before the test):
// - an invite makes a member before the invitee accepts, or another account can accept it;
// - the invite email does not say what accepting allows (run commands, change files, use connected
//   accounts, read chats) for the projects chosen;
// - a role is stored instead of permissions, or a preset expands to the wrong permissions;
// - the host is told about projects the member was not given, or keeps admitting a declined
//   invitee or a removed member;
// - a manager who is not an owner gives permissions or projects they do not hold.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { handle } from "../infra/auth-worker/src/app";
import { hetznerProvider } from "../infra/auth-worker/src/cloud/hetzner";
import type { Env } from "../infra/auth-worker/src/env";
import { randomToken, signingKeys, signJwt } from "../infra/auth-worker/src/jose";
import { DIRECTORY_SCOPE, TYP } from "../infra/auth-worker/src/oidc";
import { fakeHetzner, TOKEN } from "../infra/auth-worker/test/fake-hetzner";
import { d1 } from "../infra/auth-worker/test/harness";

const ROOT = join(import.meta.dirname, "..");
// Every migration, in order: the heartbeat reads tables of later ones (0005: the team's policy).
const MIGRATIONS = readdirSync(join(import.meta.dirname, "..", "infra", "auth-worker", "migrations"))
  .filter((m) => m.endsWith(".sql"))
  .sort()
  .map((m) => new URL(`../infra/auth-worker/migrations/${m}`, import.meta.url));
const IMAGE = "registry.example.test/aftermath-host:2026.12.1";
const START_MS = Date.UTC(2026, 11, 13, 9, 0, 0);

type Mail = { to: string; subject: string; text: string; html: string };
type Member = { accountId: string; role: string; permissions: string[]; projects: string[] | null };
type Received = {
  inviteId: string;
  teamId: string;
  name: string;
  role: string;
  permissions: string[];
  projects: { hostId: string; projectId: string; name: string }[];
  consent: { allows: string[]; doesNotAllow: string[] };
};
type Sent = { inviteId: string; email: string | null; status: string; role: string };

const bodyOf = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });

const startWorker = async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) sqlite.exec(readFileSync(m, "utf8"));
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const mail: Mail[] = [];
  const env: Env = {
    DB: d1(sqlite),
    SIGNING_KEY: JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", signing.privateKey)), kid: "k-e2e" }),
    CLOUD_IMAGE: IMAGE,
    EMAIL_ENABLED: "1",
    EMAIL_FROM: "Aftermath <team@example.test>",
    EMAIL: { send: async (m) => void mail.push({ to: m.to, subject: m.subject, text: m.text, html: m.html }) },
  };
  const hetzner = fakeHetzner();
  const provider = hetznerProvider({ token: TOKEN, fetch: hetzner.fetch, sleep: async () => undefined, hostDomain: "sslip.io" });
  const nowMs = START_MS;
  const background: Promise<unknown>[] = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await bodyOf(req);
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])),
        ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      });
      const response = await handle(request, env, { now: () => nowMs, cloud: provider, deferWork: (work) => void background.push(work()) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const keys = await signingKeys(env.SIGNING_KEY, undefined);
  const nowS = () => Math.floor(nowMs / 1000);

  /** An account signed in with a verified email, and its API as the desktop app calls it. */
  const account = (email: string) => {
    const id = randomToken(16);
    sqlite.prepare("INSERT INTO accounts (id, email, email_verified, created_at) VALUES (?, ?, 1, ?)").run(id, email, nowS());
    const token = () => signJwt(keys, TYP.access, { iss: origin, aud: origin, sub: id, client_id: "aftermath-desktop", scope: DIRECTORY_SCOPE, iat: nowS(), exp: nowS() + 3600, jti: randomToken(16) });
    const api = async (path: string, method = "GET", body?: unknown): Promise<Response> =>
      fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { id, email, api };
  };
  const settle = async () => {
    while (background.length > 0) await Promise.all(background.splice(0));
  };
  const controlToken = (): string => {
    const first = [...hetzner.servers.values()].map((s) => /printf %s '([^']+)' > \$SECRETS\/control-token/.exec(s.user_data)?.[1]).find((t) => t !== undefined);
    if (first === undefined) throw new Error("no first-boot server");
    return first;
  };
  /** The roster a team's host is given with each heartbeat. */
  const roster = async (): Promise<Member[]> => {
    const res = await fetch(`${origin}/cloud/host/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${controlToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ active: false }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { members: Member[] }).members;
  };
  return { origin, sqlite, mail, account, settle, roster, close: () => new Promise<void>((ok) => server.close(() => ok())) };
};

type World = Awaited<ReturnType<typeof startWorker>>;
let world: World | null = null;
test.afterEach(async () => {
  await world?.close();
  world = null;
});

test("cloud4-invite-consent-accept-granted-projects-only", async () => {
  const w = (world = await startWorker());
  const ada = w.account("ada@example.com");
  const bob = w.account("bob@example.com");
  const cy = w.account("cy@example.com");
  const eve = w.account("eve@example.com");

  // A team and its cloud host.
  const team = ((await (await ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string; role: string; permissions: string[] } }).team;
  expect(team.role).toBe("owner");
  const created = await ada.api("/cloud/hosts", "POST", { name: "Team box", teamId: team.teamId });
  expect(created.status).toBe(202);
  const hostId = ((await created.json()) as { host: { hostId: string } }).host.hostId;
  await w.settle();
  expect((await w.roster()).map((m) => [m.accountId, m.role, m.projects])).toEqual([[ada.id, "owner", null]]);

  // Invite bob by email as a Member of one project: the email says plainly what accepting allows.
  const invited = await ada.api(`/cloud/teams/${team.teamId}/invites`, "POST", { email: "Bob@Example.com", role: "member", projects: [{ hostId, projectId: "web", name: "Web app" }] });
  expect(invited.status).toBe(201);
  expect(((await invited.json()) as { invite: Sent }).invite).toMatchObject({ email: "bob@example.com", status: "pending", role: "member" });
  const email = w.mail.find((m) => m.to === "bob@example.com")!;
  expect(email.subject).toBe("ada@example.com invited you to Lab on Aftermath");
  expect(email.text).toContain("Read cards, their results and shared threads in: Web app");
  expect(email.text).toContain("Run commands and change files on the team's machine in: Web app");
  expect(email.text).toContain("Use the accounts connected there");
  expect(email.text).toContain("See projects you were not given");

  // Nobody is a member before accepting: the host admits only ada.
  expect((await w.roster()).map((m) => m.accountId)).toEqual([ada.id]);

  // Bob sees the invite with its consent; eve can neither see nor accept it.
  const bobsView = (await (await bob.api("/cloud/teams")).json()) as { teams: unknown[]; invites: Received[] };
  expect(bobsView.teams).toEqual([]);
  const invite = bobsView.invites[0]!;
  expect(invite).toMatchObject({ teamId: team.teamId, name: "Lab", role: "member", permissions: ["project.read", "project.write"] });
  expect(invite.projects).toEqual([{ hostId, projectId: "web", name: "Web app" }]);
  expect(invite.consent.allows.join("\n")).toContain("Run commands and change files");
  expect(((await (await eve.api("/cloud/teams")).json()) as { invites: Received[] }).invites).toEqual([]);
  expect((await eve.api(`/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(404);

  // Bob accepts: the host is told bob's permissions and only the project bob was given.
  expect((await bob.api(`/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
  expect(await w.roster()).toEqual([
    expect.objectContaining({ accountId: ada.id, role: "owner", projects: null }),
    { accountId: bob.id, role: "member", permissions: ["project.read", "project.write"], projects: ["web"] },
  ]);
  // Stored as permissions, never as a role.
  const columns = w.sqlite.prepare("PRAGMA table_info(team_members)").all().map((c) => (c as { name: string }).name);
  expect(columns).not.toContain("role");
  expect(w.sqlite.prepare("SELECT permissions FROM team_members WHERE account_id = ?").get(bob.id)).toEqual({ permissions: "project.read project.write" });

  // Cy is invited as a Viewer and declines: never admitted.
  await ada.api(`/cloud/teams/${team.teamId}/invites`, "POST", { email: "cy@example.com", role: "viewer", projects: [{ hostId, projectId: "web", name: "Web app" }] });
  const cyInvite = ((await (await cy.api("/cloud/teams")).json()) as { invites: Received[] }).invites[0]!;
  expect(cyInvite.consent.doesNotAllow).toContain("Run commands, change files or use connected accounts");
  expect((await cy.api(`/cloud/invites/${cyInvite.inviteId}/decline`, "POST")).status).toBe(204);
  expect((await w.roster()).map((m) => m.accountId)).toEqual([ada.id, bob.id]);

  // A member cannot invite; the owner sees every invite's state.
  expect((await bob.api(`/cloud/teams/${team.teamId}/invites`, "POST", { email: "dee@example.com", role: "viewer" })).status).toBe(403);
  const adasTeams = (await (await ada.api("/cloud/teams")).json()) as { teams: { invites: Sent[] }[] };
  expect(adasTeams.teams[0]!.invites.map((i) => [i.email, i.status])).toEqual([
    ["bob@example.com", "accepted"],
    ["cy@example.com", "declined"],
  ]);

  // Removing bob: the host's next roster no longer admits him.
  expect((await ada.api(`/cloud/teams/${team.teamId}/members/${bob.id}`, "DELETE")).status).toBe(204);
  expect((await w.roster()).map((m) => m.accountId)).toEqual([ada.id]);
});

test("cloud4-invite-emails-limited-per-team-and-sender-not-per-address", async () => {
  const w = (world = await startWorker());
  const ada = w.account("ada@example.com");
  const zed = w.account("zed@example.com");
  const team = ((await (await ada.api("/cloud/teams", "POST", { name: "Spam" })).json()) as { team: { teamId: string } }).team.teamId;
  // Making and withdrawing invites again and again: at most 5 emails to the address from this team.
  for (let n = 0; n < 5; n++) {
    const res = await ada.api(`/cloud/teams/${team}/invites`, "POST", { email: "dee@example.com", role: "viewer" });
    expect(res.status).toBe(201);
    const { invite } = (await res.json()) as { invite: Sent };
    expect((await ada.api(`/cloud/teams/${team}/invites/${invite.inviteId}`, "DELETE")).status).toBe(204);
  }
  const refused = await ada.api(`/cloud/teams/${team}/invites`, "POST", { email: "dee@example.com", role: "viewer" });
  expect(refused.status).toBe(429);
  expect(((await refused.json()) as { error: string }).error).toBe("too_many_invite_emails");
  expect(w.mail.filter((m) => m.to === "dee@example.com")).toHaveLength(5);
  // A stranger's sends never block a real team: Zed's team still invites Dee.
  const real = ((await (await zed.api("/cloud/teams", "POST", { name: "Real" })).json()) as { team: { teamId: string } }).team.teamId;
  expect((await zed.api(`/cloud/teams/${real}/invites`, "POST", { email: "dee@example.com", role: "member" })).status).toBe(201);
  expect(w.mail.filter((m) => m.to === "dee@example.com")).toHaveLength(6);
});

// Follow-ups (review of Cloud 4): an invite gives only what its inviter may still give when it is
// accepted, and a team host's creator keeps every project of it while they manage machines.
//
// How this can fail (written before the test):
// - an inviter lowered or removed since sending still hands out their old permissions or projects;
// - a project on a host that left the team is still granted;
// - an admin who created a host is admitted to none of its projects (roster `projects: []`).

const joinTeam = async (by: ReturnType<World["account"]>, teamId: string, who: ReturnType<World["account"]>, body: Record<string, unknown>) => {
  expect((await by.api(`/cloud/teams/${teamId}/invites`, "POST", { email: who.email, ...body })).status).toBe(201);
  const invite = ((await (await who.api("/cloud/teams")).json()) as { invites: Received[] }).invites.find((i) => i.teamId === teamId)!;
  return who.api(`/cloud/invites/${invite.inviteId}/accept`, "POST");
};

test("cloud4-invite-rechecked-against-the-inviter-at-accept", async () => {
  const w = (world = await startWorker());
  const ada = w.account("ada@example.com");
  const ann = w.account("ann@example.com");
  const bob = w.account("bob@example.com");
  const cy = w.account("cy@example.com");
  const teamId = ((await (await ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
  const hostId = ((await (await ada.api("/cloud/hosts", "POST", { name: "Team box", teamId })).json()) as { host: { hostId: string } }).host.hostId;
  await w.settle();
  const p = (projectId: string) => ({ hostId, projectId, name: projectId });

  // Ann, an Admin of web and api, invites bob as an Admin of both, and cy as a Member of web.
  expect((await joinTeam(ada, teamId, ann, { role: "admin", projects: [p("web"), p("api")] })).status).toBe(200);
  expect((await ann.api(`/cloud/teams/${teamId}/invites`, "POST", { email: bob.email, role: "admin", projects: [p("web"), p("api")] })).status).toBe(201);
  expect((await ann.api(`/cloud/teams/${teamId}/invites`, "POST", { email: cy.email, role: "member", projects: [p("web")] })).status).toBe(201);

  // The owner lowers ann (no machines, no board) and takes api from her before bob accepts.
  const lowered = ["project.read", "project.write", "members.manage"];
  expect((await ada.api(`/cloud/teams/${teamId}/members/${ann.id}`, "PUT", { permissions: lowered, projects: [p("web")] })).status).toBe(200);
  const bobsInvite = ((await (await bob.api("/cloud/teams")).json()) as { invites: Received[] }).invites[0]!;
  const accepted = await bob.api(`/cloud/invites/${bobsInvite.inviteId}/accept`, "POST");
  expect(accepted.status).toBe(200);
  expect(((await accepted.json()) as { member: { permissions: string[] } }).member.permissions).toEqual(lowered);
  // The host admits bob with what ann could still give: web only, without machines or board.
  expect((await w.roster()).find((m) => m.accountId === bob.id)).toEqual({ accountId: bob.id, role: "custom", permissions: lowered, projects: ["web"] });

  // Ann is removed from the team: her invite to cy gives nothing and is withdrawn.
  expect((await ada.api(`/cloud/teams/${teamId}/members/${ann.id}`, "DELETE")).status).toBe(204);
  const cysInvite = ((await (await cy.api("/cloud/teams")).json()) as { invites: Received[] }).invites[0]!;
  const stale = await cy.api(`/cloud/invites/${cysInvite.inviteId}/accept`, "POST");
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as { error: string; error_description: string }).error).toBe("invite_stale");
  expect((await w.roster()).map((m) => m.accountId)).not.toContain(cy.id);
  expect(((await (await cy.api("/cloud/teams")).json()) as { invites: Received[] }).invites).toEqual([]);
  const adasTeams = (await (await ada.api("/cloud/teams")).json()) as { teams: { invites: Sent[] }[] };
  expect(adasTeams.teams[0]!.invites.map((i) => `${i.email} ${i.status}`).sort()).toEqual(["ann@example.com accepted", "bob@example.com accepted"]);
});

test("cloud4-host-creator-keeps-every-project-while-managing-machines", async () => {
  const w = (world = await startWorker());
  const ada = w.account("ada@example.com");
  const ann = w.account("ann@example.com");
  const teamId = ((await (await ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
  // Ann, an Admin with no project grants, creates the team's host.
  expect((await joinTeam(ada, teamId, ann, { role: "admin" })).status).toBe(200);
  expect((await ann.api("/cloud/hosts", "POST", { name: "Ann's box", teamId })).status).toBe(202);
  await w.settle();
  // Her own host admits her to every project (as its owner), not to none.
  expect((await w.roster()).find((m) => m.accountId === ann.id)).toMatchObject({ role: "admin", projects: null });
  // Lowered to a Member (no machines.manage): by her grants only (none).
  expect((await ada.api(`/cloud/teams/${teamId}/members/${ann.id}`, "PUT", { role: "member" })).status).toBe(200);
  expect((await w.roster()).find((m) => m.accountId === ann.id)).toMatchObject({ role: "member", projects: [] });
});

/**
 * The review asked for these unit suites to run in the Test stage (the reviewer's sandbox could not):
 * the Worker's teams suite and the host's account admission (team members, the roster governing the
 * host's own account, before and after the roster loads).
 */
test("cloud4-unit-suites-teams-and-admission", async () => {
  test.setTimeout(200_000);
  const run = spawnSync(
    join(ROOT, "node_modules", ".bin", "vp"),
    ["test", "run", "infra/auth-worker/test/teams.test.ts", "packages/server/src/remote/account-admission.test.ts", "packages/server/src/cloud-host/team-roster.test.ts", "--reporter=verbose"],
    { cwd: ROOT, encoding: "utf8", timeout: 170_000, env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" } },
  );
  // eslint-disable-next-line no-control-regex
  const out = `${run.stdout}\n${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  expect(run.status, out.slice(-4000)).toBe(0);
  for (const name of [
    "invites by email > invite → email with what access allows → the invitee sees the consent → accepts → member of the projects chosen only",
    "invites by email > an invite is for its address only; declining leaves no membership",
    "permissions, not roles > a manager gives only permissions they hold and changes only members who hold no more; a team keeps an owner",
    "migration 0004: roles become permissions > each stored role becomes its preset's permissions; a pending invite by account keeps its account and hides its email",
    "review round 1 > an existing member accepting another invite changes nothing: the only owner stays owner",
    "review round 2 > making and withdrawing invites again and again does not send more invite emails than the daily limit",
    "a team member's token admits it as a person, granted only its projects with its permissions",
    "a member the roster dropped between reading the request and registering is not admitted",
    "with a roster, the host's own account demoted to Viewer is admitted as a person with its grant only",
    "with a roster, the host's own account removed from the team is refused",
    "before the roster loads, the host's own account that a roster demoted stays a person with its grants",
    "before the roster loads, the host's own account that a roster removed is refused (no fresh owner row)",
    // Follow-ups.
    "an inviter lowered since sending gives only what they still hold; one removed (or no longer a manager) gives nothing",
    "a project whose host is no longer the team's is not given; an owner's invite is otherwise given as sent",
    "an admin who creates a team host is admitted there as its owner; once they no longer manage machines, by their grants",
    "a member removed from the team and invited back is admitted again from the same device; a device removed on its own is not",
    "a member lowered on the same projects is told: its sessions end, the access log records it, its app hears the change",
  ]) {
    expect(out, `unit test ran and passed: ${name}`).toContain(`✓ `);
    expect(out.split("\n").some((line) => line.includes("✓") && line.includes(name)), `passed: ${name}`).toBe(true);
  }
});
