import { describe, expect, it } from "vite-plus/test";
import { ORG_LOGO_MAX_BYTES } from "../../../packages/contracts/src/org-logo.js";
import { claims, setup } from "./harness.js";

/*
 * UI v3 (P8c): an organization's logo (type and size checked, raster only) and its invite link
 * (create, revoke, expiry, join with consent, the secret never stored).
 */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const world = async () => {
  const w = await setup();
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
  const teams = async (user: User) =>
    (await (await api(user, "/cloud/teams")).json()) as {
      teams: { teamId: string; logo?: string; inviteLink?: { url: string; role: string; expiresAt: number; uses: number }; members: { accountId: string; role: string }[] }[];
    };
  return { w, ada, signIn, api, team, teams };
};

describe("organization logo", () => {
  it("a manager stores a PNG; every member sees it as a data URL; delete clears it", async () => {
    const t = await world();
    const data = PNG.toString("base64");
    const res = await t.api(t.ada, `/cloud/teams/${t.team}/logo`, "PUT", { type: "image/png", data });
    expect(res.status).toBe(200);
    expect(((await t.teams(t.ada)).teams[0]!.logo)).toBe(`data:image/png;base64,${data}`);
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/logo`, "DELETE")).status).toBe(204);
    expect((await t.teams(t.ada)).teams[0]!.logo).toBeUndefined();
  });

  it("refuses SVG, a type that lies about its bytes, too large a file, and non-managers", async () => {
    const t = await world();
    const put = (body: unknown) => t.api(t.ada, `/cloud/teams/${t.team}/logo`, "PUT", body);
    expect((await put({ type: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") })).status).toBe(400);
    expect((await put({ type: "image/jpeg", data: PNG.toString("base64") })).status).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(ORG_LOGO_MAX_BYTES)]).toString("base64");
    expect([400, 413]).toContain((await put({ type: "image/png", data: big })).status);
    expect((await put({ type: "image/png", data: "not base64!" })).status).toBe(400);
    const eve = await t.signIn("g-eve", "eve@example.com");
    expect((await t.api(eve, `/cloud/teams/${t.team}/logo`, "PUT", { type: "image/png", data: PNG.toString("base64") })).status).toBe(404);
    expect((await t.teams(t.ada)).teams[0]!.logo).toBeUndefined();
  });
});

describe("invite link", () => {
  it("create → preview with consent → join as a Member without projects → counted; the token is not stored", async () => {
    const t = await world();
    const made = await t.api(t.ada, `/cloud/teams/${t.team}/invite-link`, "POST", { role: "member", days: 7 });
    expect(made.status).toBe(201);
    const { inviteLink } = (await made.json()) as { inviteLink: { url: string; role: string; expiresAt: number } };
    expect(inviteLink.role).toBe("member");
    expect(inviteLink.expiresAt).toBe(t.w.nowS() + 7 * 24 * 60 * 60);
    const token = new URL(inviteLink.url).pathname.replace("/join/", "");
    // The listed link is the same one.
    expect((await t.teams(t.ada)).teams[0]!.inviteLink?.url).toBe(inviteLink.url);
    // Nothing stored can join: the secret part is in no column.
    const stored = JSON.stringify(t.w.sqlite.prepare("SELECT * FROM team_invite_links").all());
    expect(stored).not.toContain(token.split(".")[1]);

    // The page a browser opens names no team.
    const page = await t.w.call(`/join/${token}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain("Lab");
    // P8e: "Open in Aftermath" is the app's own link for the same token; pasting stays the fallback.
    expect(html).toContain(`data-testid="join-open-app" href="aftermath://join/${token}"`);
    expect(html).toContain("Open in Aftermath");
    expect(html).toContain("Join with a link");
    // A path that isn't a token gets no app link.
    const bad = await t.w.call("/join/not-a-token");
    expect(bad.status).toBe(404);
    expect(await bad.text()).not.toContain("aftermath://");

    const bob = await t.signIn("g-bob", "bob@example.com");
    const preview = (await (await t.api(bob, `/cloud/invites/link/${token}`)).json()) as { name: string; role: string; member: boolean; consent: { allows: string[] } };
    expect(preview).toMatchObject({ name: "Lab", role: "member", member: false });
    expect(preview.consent.allows.length).toBeGreaterThan(0);
    expect((await t.api(bob, `/cloud/invites/link/${token}/accept`, "POST")).status).toBe(200);
    expect((await t.teams(bob)).teams[0]).toMatchObject({ teamId: t.team });
    // Not a manager: bob sees no link.
    expect((await t.teams(bob)).teams[0]!.inviteLink).toBeUndefined();
    expect((await t.api(bob, `/cloud/invites/link/${token}/accept`, "POST")).status).toBe(409);
    expect((await t.teams(t.ada)).teams[0]!.inviteLink?.uses).toBe(1);
  });

  it("revoked, expired, replaced and forged links join nobody", async () => {
    const t = await world();
    const make = async (days = 1) =>
      new URL(((await (await t.api(t.ada, `/cloud/teams/${t.team}/invite-link`, "POST", { days })).json()) as { inviteLink: { url: string } }).inviteLink.url).pathname.replace("/join/", "");
    const bob = await t.signIn("g-bob", "bob@example.com");
    const join = (token: string) => t.api(bob, `/cloud/invites/link/${token}/accept`, "POST");

    const first = await make();
    const second = await make();
    expect((await join(first)).status).toBe(410);
    expect((await join(`${second.split(".")[0]}.${"A".repeat(32)}`)).status).toBe(404);

    expect((await t.api(t.ada, `/cloud/teams/${t.team}/invite-link`, "DELETE")).status).toBe(204);
    expect((await t.teams(t.ada)).teams[0]!.inviteLink).toBeUndefined();
    expect((await join(second)).status).toBe(410);

    const third = await make(1);
    t.w.advance(24 * 60 * 60 + 1);
    expect((await join(third)).status).toBe(410);
    expect((await t.teams(t.ada)).teams[0]!.inviteLink).toBeUndefined();
    expect((await t.teams(bob)).teams).toEqual([]);
  });

  it("only member managers make links, only Member or Viewer, for 1, 7 or 30 days", async () => {
    const t = await world();
    const link = (body: unknown) => t.api(t.ada, `/cloud/teams/${t.team}/invite-link`, "POST", body);
    expect((await link({ role: "admin" })).status).toBe(400);
    expect((await link({ role: "owner" })).status).toBe(400);
    expect((await link({ days: 90 })).status).toBe(400);
    expect((await link({ role: "viewer", days: 30 })).status).toBe(201);
    const eve = await t.signIn("g-eve", "eve@example.com");
    expect((await t.api(eve, `/cloud/teams/${t.team}/invite-link`, "POST", {})).status).toBe(404);
  });

  it("a link stops giving access once its maker can no longer manage members", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    // Bob joins as an admin by invite, makes a link, then is lowered to member.
    const { invite } = (await (await t.api(t.ada, `/cloud/teams/${t.team}/invites`, "POST", { email: "bob@example.com", role: "admin" })).json()) as { invite: { inviteId: string } };
    expect((await t.api(bob, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
    const made = (await (await t.api(bob, `/cloud/teams/${t.team}/invite-link`, "POST", {})).json()) as { inviteLink: { url: string } };
    const token = new URL(made.inviteLink.url).pathname.replace("/join/", "");
    expect((await t.api(t.ada, `/cloud/teams/${t.team}/members/${bob.id}`, "PUT", { role: "member" })).status).toBe(200);
    const cat = await t.signIn("g-cat", "cat@example.com");
    expect((await t.api(cat, `/cloud/invites/link/${token}/accept`, "POST")).status).toBe(410);
  });
});
