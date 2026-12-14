import { describe, expect, it } from "vite-plus/test";
import { b64url, b64urlDecode, signingKeys, verifyJwt } from "../src/jose.js";
import { TEAM_POLICY_AUDIENCE, TEAM_POLICY_TYP } from "../../../packages/contracts/src/team-policy.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, ISSUER, setup } from "./harness.js";

/*
 * Cloud 4d: a team's policy, edited by member managers and served signed to members and to the
 * team's hosts in the heartbeat answer.
 */

const IMAGE = "registry.example.test/aftermath-host:2026.12.1";

const world = async () => {
  const w = await setup({ CLOUD_IMAGE: IMAGE });
  const fake = fakeCloud();
  w.cloud.provider = fake.provider;
  const signIn = async (sub: string, email: string) => {
    const token = (await w.tokensFor({ sub, email, email_verified: true })).access_token;
    return { id: claims(token).sub as string, token };
  };
  type User = Awaited<ReturnType<typeof signIn>>;
  const ada = await signIn("g-ada", "ada@example.com");
  const api = (user: User, path: string, method = "GET", body?: unknown) =>
    w.call(path, { method, headers: { authorization: `Bearer ${user.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const team = ((await (await api(ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
  await api(ada, "/cloud/hosts", "POST", { name: "Team box", teamId: team });
  const beat = async () =>
    (await (
      await w.call("/cloud/host/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN!}`, "content-type": "application/json" },
        body: JSON.stringify({ active: false }),
      })
    ).json()) as { policy?: string | null };
  const keys = await signingKeys(w.env.SIGNING_KEY, w.env.SIGNING_KEY_PREVIOUS);
  return { w, ada, signIn, api, team, beat, keys };
};

const POLICY = { locked: { "sandbox.newChats": "on", "device.claudeUsesDevice": false }, allowedModels: ["claude-sonnet-5-5", "claude-opus-*"], minAppVersion: "1.4.0" };

describe("team policy", () => {
  it("a member manager sets it; members read it signed; the team's host gets it in the heartbeat", async () => {
    const t = await world();
    expect(((await (await t.api(t.ada, `/cloud/teams/${t.team}/policy`)).json()) as { policy: unknown }).policy).toBeNull();
    expect((await t.beat()).policy).toBeNull();

    const put = await t.api(t.ada, `/cloud/teams/${t.team}/policy`, "PUT", POLICY);
    expect(put.status).toBe(200);
    const { policy, token } = (await put.json()) as { policy: Record<string, unknown>; token: string };
    expect(policy).toMatchObject({ teamId: t.team, version: 1, ...POLICY });

    const payload = await verifyJwt(t.keys, token, TEAM_POLICY_TYP, t.w.nowS());
    expect(payload).toMatchObject({ iss: ISSUER, aud: TEAM_POLICY_AUDIENCE, sub: t.team, ver: 1, ...POLICY });

    // A second change bumps the version; the host's heartbeat carries the newest, signed.
    await t.api(t.ada, `/cloud/teams/${t.team}/policy`, "PUT", { ...POLICY, minAppVersion: "1.5.0" });
    const beat = await t.beat();
    const fromBeat = await verifyJwt(t.keys, beat.policy!, TEAM_POLICY_TYP, t.w.nowS());
    expect(fromBeat).toMatchObject({ ver: 2, minAppVersion: "1.5.0" });
  });

  it("a tampered policy token does not verify", async () => {
    const t = await world();
    const { token } = (await (await t.api(t.ada, `/cloud/teams/${t.team}/policy`, "PUT", POLICY)).json()) as { token: string };
    const [h, p, s] = token.split(".") as [string, string, string];
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p))) as Record<string, unknown>;
    const forged = `${h}.${b64url(new TextEncoder().encode(JSON.stringify({ ...payload, allowedModels: null })))}.${s}`;
    expect(await verifyJwt(t.keys, forged, TEAM_POLICY_TYP, t.w.nowS())).toBeNull();
    // Nor does it pass for another kind of token.
    expect(await verifyJwt(t.keys, token, "at+jwt", t.w.nowS())).toBeNull();
  });

  it("only member managers change it; a member reads it; strangers see no team", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const res = await t.api(t.ada, `/cloud/teams/${t.team}/invites`, "POST", { email: "bob@example.com", role: "member" });
    const { invite } = (await res.json()) as { invite: { inviteId: string } };
    expect((await t.api(bob, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);
    await t.api(t.ada, `/cloud/teams/${t.team}/policy`, "PUT", POLICY);

    expect((await t.api(bob, `/cloud/teams/${t.team}/policy`, "PUT", { locked: {} })).status).toBe(403);
    const read = (await (await t.api(bob, `/cloud/teams/${t.team}/policy`)).json()) as { policy: { locked: unknown }; token: string };
    expect(read.policy.locked).toEqual(POLICY.locked);
    expect(typeof read.token).toBe("string");

    const eve = await t.signIn("g-eve", "eve@example.com");
    expect((await t.api(eve, `/cloud/teams/${t.team}/policy`)).status).toBe(404);
  });

  it("refuses a setting that cannot be locked, a value it does not take, a bad version or model", async () => {
    const t = await world();
    const put = (body: unknown) => t.api(t.ada, `/cloud/teams/${t.team}/policy`, "PUT", body);
    expect((await put({ locked: { "selfUpdate.repoPath": "/x" } })).status).toBe(400);
    expect((await put({ locked: { "power.keepAwake": "sometimes" } })).status).toBe(400);
    expect((await put({ minAppVersion: "latest" })).status).toBe(400);
    expect((await put({ allowedModels: ["has space"] })).status).toBe(400);
    expect((await put({ allowedModels: null, minAppVersion: null })).status).toBe(200);
  });
});
