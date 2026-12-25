import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { INVITE_EMAILS_PER_ADDRESS, INVITE_EMAIL_WINDOW_S, RESEND_GAP_S, INVITE_SENDS_MAX } from "../src/cloud/teams.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, setup } from "./harness.js";

/*
 * Cloud 4: teams with permissions (roles only as presets), invites by email with consent, per-project
 * grants the team's hosts admit members to.
 */

const IMAGE = "registry.example.test/aftermath-host:2026.12.1";

const world = async () => {
  const w = await setup({ CLOUD_IMAGE: IMAGE });
  const fake = fakeCloud();
  w.cloud.provider = fake.provider;
  const signIn = async (sub: string, email: string) => {
    const mint = async () => ({ token: (await w.tokensFor({ sub, email, email_verified: true })).access_token, at: w.nowS() });
    let held = await mint();
    return {
      id: claims(held.token).sub as string,
      token: async () => {
        if (w.nowS() - held.at > 3000) held = await mint();
        return held.token;
      },
    };
  };
  type User = Awaited<ReturnType<typeof signIn>>;
  const ada = await signIn("g-ada", "ada@example.com");
  const api = async (user: User, path: string, method = "GET", body?: unknown) =>
    w.call(path, { method, headers: { authorization: `Bearer ${await user.token()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const team = ((await (await api(ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
  const host = ((await (await api(ada, "/cloud/hosts", "POST", { name: "Team box", teamId: team })).json()) as { host: { hostId: string } }).host.hostId;
  const beat = async () =>
    (await (
      await w.call("/cloud/host/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN!}`, "content-type": "application/json" },
        body: JSON.stringify({ active: false }),
      })
    ).json()) as { members: { accountId: string; role: string; permissions: string[]; projects: string[] | null }[] };
  const invite = (user: User, body: Record<string, unknown>) => api(user, `/cloud/teams/${team}/invites`, "POST", body);
  return { w, fake, ada, signIn, api, team, host, beat, invite };
};

type Received = {
  inviteId: string;
  teamId: string;
  name: string;
  role: string;
  permissions: string[];
  projects: { hostId: string; projectId: string; name: string }[];
  invitedBy: string | null;
  consent: { allows: string[]; doesNotAllow: string[] };
};
type Sent = { inviteId: string; email: string | null; status: string; role: string; sends: number };
type Teams = {
  teams: { teamId: string; members: { accountId: string; email: string | null; role: string; permissions: string[]; projects: { projectId: string }[] }[]; invites: Sent[] }[];
  invites: Received[];
};

describe("invites by email", () => {
  it("invite → email with what access allows → the invitee sees the consent → accepts → member of the projects chosen only", async () => {
    const t = await world();
    const res = await t.invite(t.ada, { email: " Bob@Example.com ", role: "member", projects: [{ hostId: t.host, projectId: "web", name: "Web app" }] });
    expect(res.status).toBe(201);
    const { invite, sent } = (await res.json()) as { invite: Sent; sent: boolean };
    expect(sent).toBe(true);
    expect(invite).toMatchObject({ email: "bob@example.com", status: "pending", role: "member", sends: 1 });

    const mail = t.w.mail.at(-1)!;
    expect(mail.to).toBe("bob@example.com");
    expect(mail.subject).toBe("ada@example.com invited you to Lab on Aftermath");
    expect(mail.text).toContain("Run commands and change files on the team's machine in: Web app");
    expect(mail.text).toContain("Use the accounts connected there");
    expect(mail.text).toContain("See projects you were not given");

    // Not a member yet: the host does not admit bob.
    expect((await t.beat()).members.map((m) => m.role)).toEqual(["owner"]);

    const bob = await t.signIn("g-bob", "bob@example.com");
    const theirs = (await (await t.api(bob, "/cloud/teams")).json()) as Teams;
    expect(theirs.teams).toEqual([]);
    expect(theirs.invites).toHaveLength(1);
    const got = theirs.invites[0]!;
    expect(got).toMatchObject({ teamId: t.team, name: "Lab", role: "member", permissions: ["project.read", "project.write"], invitedBy: "ada@example.com" });
    expect(got.projects).toEqual([{ hostId: t.host, projectId: "web", name: "Web app" }]);
    expect(got.consent.allows.join("\n")).toMatch(/Read cards, their results and shared threads in: Web app/);

    expect((await t.api(bob, `/cloud/invites/${got.inviteId}/accept`, "POST")).status).toBe(200);
    const beat = await t.beat();
    expect(beat.members).toEqual([
      expect.objectContaining({ accountId: t.ada.id, role: "owner", projects: null }),
      { accountId: bob.id, role: "member", permissions: ["project.read", "project.write"], projects: ["web"] },
    ]);
    const mine = (await (await t.api(t.ada, "/cloud/teams")).json()) as Teams;
    expect(mine.teams[0]!.members[1]).toMatchObject({ email: "bob@example.com", role: "member", projects: [{ projectId: "web" }] });
    expect(mine.teams[0]!.invites.map((i) => i.status)).toEqual(["accepted"]);
    // Accepted once: it is gone from bob's list and cannot be accepted again.
    expect(((await (await t.api(bob, "/cloud/teams")).json()) as Teams).invites).toEqual([]);
    expect((await t.api(bob, `/cloud/invites/${got.inviteId}/accept`, "POST")).status).toBe(404);
  });

  it("an invite is for its address only; declining leaves no membership", async () => {
    const t = await world();
    const { invite } = (await (await t.invite(t.ada, { email: "bob@example.com", role: "viewer" })).json()) as { invite: Sent };
    const eve = await t.signIn("g-eve", "eve@example.com");
    expect(((await (await t.api(eve, "/cloud/teams")).json()) as Teams).invites).toEqual([]);
    expect((await t.api(eve, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(404);

    const bob = await t.signIn("g-bob", "bob@example.com");
    expect((await t.api(bob, `/cloud/invites/${invite.inviteId}/decline`, "POST")).status).toBe(204);
    expect((await t.beat()).members).toHaveLength(1);
    const mine = (await (await t.api(t.ada, "/cloud/teams")).json()) as Teams;
    expect(mine.teams[0]!.invites.map((i) => i.status)).toEqual(["declined"]);
  });

  it("resend: not twice within a minute, at most a few times; withdraw: the invitee can no longer accept", async () => {
    const t = await world();
    const { invite } = (await (await t.invite(t.ada, { email: "bob@example.com", role: "member" })).json()) as { invite: Sent };
    const resend = () => t.api(t.ada, `/cloud/teams/${t.team}/invites/${invite.inviteId}/resend`, "POST");
    expect((await resend()).status).toBe(429);
    for (let n = 2; n <= INVITE_SENDS_MAX; n++) {
      t.w.advance(RESEND_GAP_S);
      const res = await resend();
      expect(res.status).toBe(200);
      expect(((await res.json()) as { invite: Sent }).invite.sends).toBe(n);
    }
    t.w.advance(RESEND_GAP_S);
    expect((await resend()).status).toBe(429);
    expect(t.w.mail.filter((m) => m.to === "bob@example.com")).toHaveLength(INVITE_SENDS_MAX);

    // Inviting the same address again updates the pending invite; it is not a second one.
    expect((await t.invite(t.ada, { email: "bob@example.com", role: "viewer" })).status).toBe(200);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/invites/${invite.inviteId}`, "DELETE")).status).toBe(204);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/invites/${invite.inviteId}`, "DELETE")).status).toBe(409);
    const bob = await t.signIn("g-bob", "bob@example.com");
    expect(((await (await t.api(bob, "/cloud/teams")).json()) as Teams).invites).toEqual([]);
    expect((await t.api(bob, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(404);
  });

  it("projects must be of the team's own hosts", async () => {
    const t = await world();
    const res = await t.invite(t.ada, { email: "bob@example.com", role: "member", projects: [{ hostId: "h-somebody-else", projectId: "web", name: "Web" }] });
    expect(res.status).toBe(400);
    expect((await t.invite(t.ada, { email: "not an email", role: "member" })).status).toBe(400);
    expect((await t.invite(t.ada, { email: "bob@example.com", permissions: ["project.read", "root"] })).status).toBe(400);
  });
});

describe("permissions, not roles", () => {
  it("a manager gives only permissions they hold and changes only members who hold no more; a team keeps an owner", async () => {
    const t = await world();
    const join = async (sub: string, email: string, body: Record<string, unknown>, by = t.ada) => {
      const { invite } = (await (await t.invite(by, { email, ...body })).json()) as { invite: Sent };
      const user = await t.signIn(sub, email);
      expect((await t.api(user, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
      return user;
    };
    const ann = await join("g-ann", "ann@example.com", { role: "admin" });
    const bob = await join("g-bob", "bob@example.com", { role: "member" });

    // A member cannot invite.
    expect((await t.invite(bob, { email: "cy@example.com", role: "viewer" })).status).toBe(403);
    // An admin cannot give billing (they do not hold it), nor touch the owner.
    expect((await t.invite(ann, { email: "cy@example.com", permissions: ["project.read", "billing"] })).status).toBe(403);
    expect((await t.invite(ann, { email: "cy@example.com", role: "viewer" })).status).toBe(201);
    expect((await t.api(ann, `/cloud/teams/${t.team}/members/${t.ada.id}`, "PUT", { role: "viewer" })).status).toBe(403);
    expect((await t.api(ann, `/cloud/teams/${t.team}/members/${t.ada.id}`, "DELETE")).status).toBe(403);
    // An admin with no projects cannot give one; once given it (by the owner), they can.
    const toApi = { permissions: ["board.manage"], projects: [{ hostId: t.host, projectId: "api", name: "API" }] };
    expect((await t.api(ann, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", toApi)).status).toBe(403);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "PUT", { role: "admin", projects: [{ hostId: t.host, projectId: "api", name: "API" }] })).status).toBe(200);
    // An admin changes a member: custom permissions are stored as such, shown as "custom".
    const res = await t.api(ann, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", { permissions: ["board.manage"], projects: [{ hostId: t.host, projectId: "api", name: "API" }] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { member: { role: string; permissions: string[] } }).member).toMatchObject({
      role: "custom",
      permissions: ["project.read", "project.write", "board.manage"],
    });
    expect((await t.beat()).members.find((m) => m.accountId === bob.id)!.projects).toEqual(["api"]);
    // Only a member with the billing permission sets spend limits.
    expect((await t.api(ann, "/cloud/limits", "PUT", { teamId: t.team, period: "daily", usd: 5 })).status).toBe(403);
    expect((await t.api(t.ada, "/cloud/limits", "PUT", { teamId: t.team, period: "daily", usd: 5 })).status).toBe(200);

    // The last owner cannot be removed or lowered; with a second owner they can.
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${t.ada.id}`, "PUT", { role: "admin" })).status).toBe(409);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "PUT", { role: "owner" })).status).toBe(200);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${t.ada.id}`, "PUT", { role: "admin" })).status).toBe(200);

    // A manager who is not an owner gives only projects they were given themselves.
    // (ann is an owner by now: ada lowered herself above.)
    const ann2 = await join("g-ann2", "ann2@example.com", { role: "admin", projects: [{ hostId: t.host, projectId: "web", name: "Web" }] }, ann);
    expect((await t.invite(ann2, { email: "dee@example.com", role: "viewer", projects: [{ hostId: t.host, projectId: "secret", name: "Secret" }] })).status).toBe(403);
    expect((await t.api(ann2, `/cloud/teams/${t.team}/members/${ann2.id}`, "PUT", { role: "admin", projects: [{ hostId: t.host, projectId: "secret", name: "Secret" }] })).status).toBe(403);
    expect((await t.invite(ann2, { email: "dee@example.com", role: "viewer", projects: [{ hostId: t.host, projectId: "web", name: "Web" }] })).status).toBe(201);

    // A member leaves on their own, with their grants; they still cannot remove anyone else.
    const eve = await join("g-eve", "eve@example.com", { role: "viewer", projects: [{ hostId: t.host, projectId: "web", name: "Web" }] }, ann);
    expect((await t.api(eve, `/cloud/teams/${t.team}/members/${bob.id}`, "DELETE")).status).toBe(403);
    expect((await t.api(eve, `/cloud/teams/${t.team}/members/${eve.id}`, "DELETE")).status).toBe(204);
    expect((await t.beat()).members.map((m) => m.accountId)).not.toContain(eve.id);
    // Once out, they are a stranger to it.
    expect((await t.api(eve, `/cloud/teams/${t.team}/members/${eve.id}`, "DELETE")).status).toBe(404);

    // Removing a member takes their project grants with them.
    expect((await t.api(ann, `/cloud/teams/${t.team}/members/${bob.id}`, "DELETE")).status).toBe(204);
    expect((await t.beat()).members.map((m) => m.accountId)).not.toContain(bob.id);
  });
});

describe("migration 0004: roles become permissions", () => {
  it("each stored role becomes its preset's permissions; a pending invite by account keeps its account and hides its email", () => {
    const db = new DatabaseSync(":memory:");
    const run = (file: string) => db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
    run("0001_init.sql");
    run("0002_cloud.sql");
    run("0003_cloud_requests.sql");
    db.exec(`INSERT INTO accounts (id, email, email_verified, created_at) VALUES ('a', 'a@x.test', 1, 0), ('b', 'b@x.test', 1, 0), ('c', 'c@x.test', 1, 0), ('d', 'd@x.test', 1, 0);
      INSERT INTO teams (id, name, created_at) VALUES ('t-team0001', 'Lab', 0);
      INSERT INTO team_members (team_id, account_id, role, created_at) VALUES ('t-team0001', 'a', 'owner', 0), ('t-team0001', 'b', 'admin', 1), ('t-team0001', 'c', 'viewer', 2);
      INSERT INTO accounts (id, email, email_verified, created_at) VALUES ('e', NULL, 0, 0), ('f', NULL, 0, 0);
      INSERT INTO team_invites (team_id, account_id, role, invited_by, created_at) VALUES ('t-team0001', 'd', 'member', 'a', 3), ('t-team0001', 'e', 'viewer', 'a', 4), ('t-team0001', 'f', 'viewer', 'a', 5);`);
    run("0004_team_permissions.sql");
    const members = db.prepare("SELECT account_id, permissions FROM team_members ORDER BY account_id").all();
    expect(members).toEqual([
      { account_id: "a", permissions: "project.read project.write board.manage machines.manage members.manage billing" },
      { account_id: "b", permissions: "project.read project.write board.manage machines.manage members.manage" },
      { account_id: "c", permissions: "project.read" },
    ]);
    expect(db.prepare("PRAGMA table_info(team_members)").all().map((c) => (c as { name: string }).name)).not.toContain("role");
    const invites = db.prepare("SELECT account_id, email, permissions, status, by_email FROM team_invites ORDER BY account_id").all();
    // Accounts without an email (two of them in one team) migrate too.
    expect(invites).toEqual([
      { account_id: "d", email: "d@x.test", permissions: "project.read project.write", status: "pending", by_email: 0 },
      { account_id: "e", email: "", permissions: "project.read", status: "pending", by_email: 0 },
      { account_id: "f", email: "", permissions: "project.read", status: "pending", by_email: 0 },
    ]);
  });
});

describe("review round 1", () => {
  it("a member cannot be set to no permission at all (remove them instead)", async () => {
    const t = await world();
    const { invite } = (await (await t.invite(t.ada, { email: "bob@example.com", role: "member" })).json()) as { invite: Sent };
    const bob = await t.signIn("g-bob", "bob@example.com");
    await t.api(bob, `/cloud/invites/${invite.inviteId}/accept`, "POST");
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", { permissions: [] })).status).toBe(400);
    expect((await t.beat()).members.find((m) => m.accountId === bob.id)!.permissions).toEqual(["project.read", "project.write"]);
  });

  it("a manager who is not an owner replaces only the grants they hold; the member keeps the rest", async () => {
    const t = await world();
    const p = (projectId: string) => ({ hostId: t.host, projectId, name: projectId });
    const join = async (sub: string, email: string, body: Record<string, unknown>) => {
      const { invite } = (await (await t.invite(t.ada, { email, ...body })).json()) as { invite: Sent };
      const user = await t.signIn(sub, email);
      expect((await t.api(user, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
      return user;
    };
    const ann = await join("g-ann", "ann@example.com", { role: "admin", projects: [p("p1")] });
    const bob = await join("g-bob", "bob@example.com", { role: "member", projects: [p("p1"), p("p2"), p("p3")] });
    expect((await t.api(ann, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", { role: "viewer", projects: [] })).status).toBe(200);
    expect((await t.beat()).members.find((m) => m.accountId === bob.id)!.projects).toEqual(["p2", "p3"]);
    // An owner replaces all of them.
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", { role: "viewer", projects: [p("p1")] })).status).toBe(200);
    expect((await t.beat()).members.find((m) => m.accountId === bob.id)!.projects).toEqual(["p1"]);
  });

  it("an existing member accepting another invite changes nothing: the only owner stays owner", async () => {
    const t = await world();
    const ann = await t.signIn("g-ann", "ann@example.com");
    // A viewer invite to ann's address waits while ann joins another way, as an owner.
    const { invite: viewer } = (await (await t.invite(t.ada, { email: "ann@example.com", role: "viewer" })).json()) as { invite: Sent };
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "PUT", { role: "owner" })).status).toBe(202);
    const byAccount = ((await (await t.api(ann, "/cloud/teams")).json()) as Teams).invites.find((i) => i.role === "owner")!;
    expect((await t.api(ann, `/cloud/invites/${byAccount.inviteId}/accept`, "POST")).status).toBe(200);
    // ada steps down: ann is the only owner.
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${t.ada.id}`, "PUT", { role: "admin" })).status).toBe(200);
    // Accepting the old viewer invite changes nothing.
    const res = await t.api(ann, `/cloud/invites/${viewer.inviteId}/accept`, "POST");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("already_member");
    expect((await t.beat()).members.find((m) => m.accountId === ann.id)!.role).toBe("owner");
    expect(((await (await t.api(ann, "/cloud/teams")).json()) as Teams).invites).toEqual([]);
  });
});

describe("review round 2", () => {
  it("making and withdrawing invites again and again does not send more invite emails than the daily limit", async () => {
    const t = await world();
    for (let n = 0; n < INVITE_EMAILS_PER_ADDRESS; n++) {
      const res = await t.invite(t.ada, { email: "victim@example.com", role: "viewer" });
      expect(res.status).toBe(201);
      const { invite } = (await res.json()) as { invite: Sent };
      expect((await t.api(t.ada, `/cloud/teams/${t.team}/invites/${invite.inviteId}`, "DELETE")).status).toBe(204);
    }
    expect((await t.invite(t.ada, { email: "victim@example.com", role: "viewer" })).status).toBe(429);
    expect(t.w.mail.filter((m) => m.to === "victim@example.com")).toHaveLength(INVITE_EMAILS_PER_ADDRESS);
    // Another team of the same sender does not get around it: the limit is also the sender's.
    const other = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Other" })).json()) as { team: { teamId: string } }).team.teamId;
    expect((await t.api(t.ada, `/cloud/teams/${other}/invites`, "POST", { email: "victim@example.com", role: "viewer" })).status).toBe(429);
    // A stranger's sends never block a real team: someone else's team still invites the address.
    const zed = await t.signIn("g-zed", "zed@example.com");
    const real = ((await (await t.api(zed, "/cloud/teams", "POST", { name: "Real team" })).json()) as { team: { teamId: string } }).team.teamId;
    expect((await t.api(zed, `/cloud/teams/${real}/invites`, "POST", { email: "victim@example.com", role: "viewer" })).status).toBe(201);
    // A day later it is allowed again.
    t.w.advance(INVITE_EMAIL_WINDOW_S + 1);
    expect((await t.invite(t.ada, { email: "victim@example.com", role: "viewer" })).status).toBe(201);
  });
});

describe("follow-ups: an invite gives only what its inviter may give when it is accepted", () => {
  const p = (host: string, projectId: string) => ({ hostId: host, projectId, name: projectId });

  it("an inviter lowered since sending gives only what they still hold; one removed (or no longer a manager) gives nothing", async () => {
    const t = await world();
    const join = async (sub: string, email: string, body: Record<string, unknown>, by = t.ada) => {
      const { invite } = (await (await t.invite(by, { email, ...body })).json()) as { invite: Sent };
      const user = await t.signIn(sub, email);
      expect((await t.api(user, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
      return user;
    };
    const ann = await join("g-ann", "ann@example.com", { role: "admin", projects: [p(t.host, "web"), p(t.host, "api")] });
    // ann invites bob as an admin to both of her projects, and cy as a member to web.
    const { invite: toBob } = (await (await t.invite(ann, { email: "bob@example.com", role: "admin", projects: [p(t.host, "web"), p(t.host, "api")] })).json()) as { invite: Sent };
    const { invite: toCy } = (await (await t.invite(ann, { email: "cy@example.com", role: "member", projects: [p(t.host, "web")] })).json()) as { invite: Sent };
    // The owner lowers ann to a member manager without machines and takes api from her.
    expect(
      (await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "PUT", { permissions: ["project.read", "project.write", "members.manage"], projects: [p(t.host, "web")] })).status,
    ).toBe(200);
    const bob = await t.signIn("g-bob", "bob@example.com");
    const res = await t.api(bob, `/cloud/invites/${toBob.inviteId}/accept`, "POST");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { member: { permissions: string[] } }).member.permissions).toEqual(["project.read", "project.write", "members.manage"]);
    const bobThere = (await t.beat()).members.find((m) => m.accountId === bob.id)!;
    expect(bobThere).toMatchObject({ permissions: ["project.read", "project.write", "members.manage"], projects: ["web"] });

    // ann is removed from the team: her pending invite to cy gives nothing and is withdrawn.
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "DELETE")).status).toBe(204);
    const cy = await t.signIn("g-cy", "cy@example.com");
    const stale = await t.api(cy, `/cloud/invites/${toCy.inviteId}/accept`, "POST");
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toBe("invite_stale");
    expect((await t.beat()).members.map((m) => m.accountId)).not.toContain(cy.id);
    expect(((await (await t.api(cy, "/cloud/teams")).json()) as Teams).invites).toEqual([]);
  });

  it("a project whose host is no longer the team's is not given; an owner's invite is otherwise given as sent", async () => {
    const t = await world();
    const second = ((await (await t.api(t.ada, "/cloud/hosts", "POST", { name: "Second box", teamId: t.team })).json()) as { host: { hostId: string } }).host.hostId;
    const { invite } = (await (await t.invite(t.ada, { email: "bob@example.com", role: "member", projects: [p(t.host, "web"), p(second, "api")] })).json()) as { invite: Sent };
    // The second host leaves the team (here: its row is gone, as after a removal).
    t.w.sqlite.prepare("DELETE FROM cloud_hosts WHERE id = ?").run(second);
    const bob = await t.signIn("g-bob", "bob@example.com");
    const res = await t.api(bob, `/cloud/invites/${invite.inviteId}/accept`, "POST");
    expect(res.status).toBe(200);
    const { member } = (await res.json()) as { member: { permissions: string[]; projects: { hostId: string; projectId: string }[] } };
    expect(member.permissions).toEqual(["project.read", "project.write"]);
    expect(member.projects).toEqual([{ hostId: t.host, projectId: "web", name: "web" }]);
  });
});

describe("follow-ups: a host's creator keeps every project of it while they manage machines", () => {
  it("an admin who creates a team host is admitted there as its owner; once they no longer manage machines, by their grants", async () => {
    const t = await world();
    const { invite } = (await (await t.invite(t.ada, { email: "ann@example.com", role: "admin" })).json()) as { invite: Sent };
    const ann = await t.signIn("g-ann", "ann@example.com");
    expect((await t.api(ann, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
    const theirs = ((await (await t.api(ann, "/cloud/hosts", "POST", { name: "Ann's box", teamId: t.team })).json()) as { host: { hostId: string } }).host.hostId;
    const spec = t.fake.specs().find((s) => s.hostId === theirs)!;
    const beatOf = async () =>
      (
        (await (
          await t.w.call("/cloud/host/heartbeat", {
            method: "POST",
            headers: { authorization: `Bearer ${spec.secret.AFTERMATH_CONTROL_TOKEN!}`, "content-type": "application/json" },
            body: JSON.stringify({ active: false }),
          })
        ).json()) as { members: { accountId: string; projects: string[] | null }[] }
      ).members;
    expect((await beatOf()).find((m) => m.accountId === ann.id)!.projects).toBeNull();
    // On the team's other host, which ann did not create, she has only her grants (none).
    expect((await t.beat()).members.find((m) => m.accountId === ann.id)!.projects).toEqual([]);
    // Lowered to a member: her own host admits her by her grants only.
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${ann.id}`, "PUT", { role: "member" })).status).toBe(200);
    expect((await beatOf()).find((m) => m.accountId === ann.id)!.projects).toEqual([]);
  });
});
