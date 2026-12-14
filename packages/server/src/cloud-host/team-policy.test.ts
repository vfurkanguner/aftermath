import { belowMinimumVersion, lockedSettingChanged, modelAllowed, TEAM_POLICY_AUDIENCE, TEAM_POLICY_TYP } from "@aftermath/contracts";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, test } from "vite-plus/test";
import { makeTeamPolicyStore, verifyTeamPolicy } from "./team-policy.js";

/*
 * Cloud 4d: the host takes a team policy only when the Worker signed it (its JWKS), for this team,
 * with the policy's `typ` and audience; a tampered one is refused whole.
 */

const ISSUER = "https://auth.example.test";
const TEAM = "t-lab00000";

const setup = async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const nowS = Math.floor(Date.now() / 1000);
  const sign = (claims: Record<string, unknown>, opts: { typ?: string; key?: CryptoKey | import("jose").KeyObject } = {}) =>
    new SignJWT({ ver: 2, locked: { "device.claudeUsesDevice": false }, allowedModels: ["claude-sonnet-5-5"], minAppVersion: "1.4.0", ...claims })
      .setProtectedHeader({ alg: "ES256", kid: "k1", typ: opts.typ ?? TEAM_POLICY_TYP })
      .setIssuer(ISSUER)
      .setAudience(TEAM_POLICY_AUDIENCE)
      .setSubject(typeof claims.sub === "string" ? claims.sub : TEAM)
      .setIssuedAt(nowS)
      .setExpirationTime(nowS + 3600)
      .sign(opts.key ?? privateKey);
  return { keys, sign, check: { keys, issuer: ISSUER, teamId: TEAM } };
};

test("a policy the Worker signed for this team is taken", async () => {
  const t = await setup();
  const policy = await verifyTeamPolicy(await t.sign({}), t.check);
  expect(policy).toEqual({ teamId: TEAM, version: 2, locked: { "device.claudeUsesDevice": false }, allowedModels: ["claude-sonnet-5-5"], minAppVersion: "1.4.0" });
});

test("a tampered policy is refused", async () => {
  const t = await setup();
  const [h, p, s] = (await t.sign({})).split(".") as [string, string, string];
  const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>;
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...payload, allowedModels: null, locked: {} })).toString("base64url")}.${s}`;
  expect(await verifyTeamPolicy(forged, t.check)).toBeNull();
});

test("a policy signed by another key, for another team, of another typ or with a bad field is refused", async () => {
  const t = await setup();
  const other = await generateKeyPair("ES256");
  expect(await verifyTeamPolicy(await t.sign({}, { key: other.privateKey }), t.check)).toBeNull();
  expect(await verifyTeamPolicy(await t.sign({ sub: "t-other000" }), t.check)).toBeNull();
  expect(await verifyTeamPolicy(await t.sign({}, { typ: "at+jwt" }), t.check)).toBeNull();
  expect(await verifyTeamPolicy(await t.sign({ locked: { "selfUpdate.repoPath": "/x" } }), t.check)).toBeNull();
  expect(await verifyTeamPolicy(await t.sign({}), { ...t.check, issuer: "https://evil.example" })).toBeNull();
});

test("the store keeps the newest version", () => {
  const store = makeTeamPolicyStore();
  const p = (version: number) => ({ teamId: TEAM, version, locked: {}, allowedModels: null, minAppVersion: null });
  expect(store.set(p(3))).toBe(true);
  expect(store.set(p(2))).toBe(false);
  expect(store.current()?.version).toBe(3);
  expect(store.set(null)).toBe(true);
  expect(store.current()).toBeNull();
});

test("the model gate: a list allows only its models (a trailing * a prefix); no list allows any", () => {
  expect(modelAllowed(null, "claude-opus-5-5")).toBe(true);
  expect(modelAllowed({ allowedModels: null }, "claude-opus-5-5")).toBe(true);
  expect(modelAllowed({ allowedModels: ["claude-sonnet-5-5"] }, "claude-sonnet-5-5")).toBe(true);
  expect(modelAllowed({ allowedModels: ["claude-sonnet-5-5"] }, "claude-opus-5-5")).toBe(false);
  expect(modelAllowed({ allowedModels: ["claude-opus-*"] }, "claude-opus-5-5")).toBe(true);
  expect(modelAllowed({ allowedModels: [] }, "claude-opus-5-5")).toBe(false);
});

test("the minimum app version", () => {
  expect(belowMinimumVersion({ minAppVersion: "1.4.0" }, "1.3.9")).toBe(true);
  expect(belowMinimumVersion({ minAppVersion: "1.4.0" }, "1.4.0")).toBe(false);
  expect(belowMinimumVersion({ minAppVersion: "1.4.0" }, "1.10.0")).toBe(false);
  expect(belowMinimumVersion({ minAppVersion: "1.4.0" }, "")).toBe(true);
  expect(belowMinimumVersion({ minAppVersion: null }, "")).toBe(false);
});

test("a patch that keeps a locked value is fine; one that changes it names the key", () => {
  const policy = { locked: { "power.keepAwake": "off" as const } };
  expect(lockedSettingChanged({ power: { keepAwake: "off" } }, policy)).toBeUndefined();
  expect(lockedSettingChanged({ notify: {} }, policy)).toBeUndefined();
  expect(lockedSettingChanged({ power: { keepAwake: "always" } }, policy)).toBe("power.keepAwake");
});
