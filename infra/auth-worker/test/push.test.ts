import { describe, expect, it } from "vite-plus/test";
import { cleanup } from "../src/app.js";
import { CHALLENGE_KEY, CHALLENGE_TTL_S } from "../src/push.js";
import { fakeCloud } from "./fake-cloud.js";
import { type ProviderIdentity, p8Key, setup } from "./harness.js";

/*
 * Push through the Worker (AFT-552): a phone registers its APNs token under its account, a Mac of
 * the same account (or one it is paired to) sends through `/push/send`, and the Worker signs for a
 * fake APNs. A stranger's token is refused, a 410 removes it.
 */

type World = Awaited<ReturnType<typeof setup>>;

const NOISE_PUB = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=";
const ADA: ProviderIdentity = { sub: "g-ada", email: "ada@example.com", email_verified: true };
const BOB: ProviderIdentity = { sub: "g-bob", email: "bob@example.com", email_verified: true };
const PHONE = "a1".repeat(32);
const OTHER_PHONE = "b2".repeat(32);
const PAYLOAD = JSON.stringify({
  aps: { alert: { title: "Aftermath", body: "New activity" }, "mutable-content": 1, category: "APPROVAL", "thread-id": "abcDEF123_-", "interruption-level": "time-sensitive" },
  e: "c2VhbGVkLWVudmVsb3Bl",
});

interface ApnsCall {
  url: string;
  headers: Record<string, string>;
  body: string;
  signatureOk: boolean;
}

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const world = async (opts: { apnsKey?: boolean } = {}) => {
  const key = await p8Key();
  const w = await setup(opts.apnsKey === false ? {} : { APNS_PRIVATE_KEY: key.pem, APNS_KEY_ID: "59M42PCMM5", APNS_TEAM_ID: "W2PV8U8APL" });
  /** Alert pushes (what a Mac sends). */
  const apns: ApnsCall[] = [];
  /** Silent pushes carrying a registration's one-time code, as the phone holding `token` gets them. */
  const challenges: (ApnsCall & { token: string; code: string })[] = [];
  const answers: { status: number; reason?: string }[] = [];
  const challengeAnswers: { status: number; reason?: string }[] = [];
  w.fakes.apns = async (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const [h, c, s] = (headers.authorization ?? "").replace(/^bearer /, "").split(".");
    const signatureOk = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, b64(s ?? ""), new TextEncoder().encode(`${h}.${c}`));
    const call = { url, headers, body: String(init.body), signatureOk };
    let answer: { status: number; reason?: string };
    if (headers["apns-push-type"] === "background") {
      const code = (JSON.parse(call.body) as Record<string, unknown>)[CHALLENGE_KEY] as string;
      challenges.push({ ...call, token: url.split("/").at(-1)!, code });
      answer = challengeAnswers.shift() ?? { status: 200 };
    } else {
      apns.push(call);
      answer = answers.shift() ?? { status: 200 };
    }
    return new Response(answer.reason === undefined ? null : JSON.stringify({ reason: answer.reason }), { status: answer.status });
  };
  const limits = { account: true, device: true };
  const limitKeys: string[] = [];
  w.env.PUSH_ACCOUNT_LIMITER = { limit: async ({ key: k }) => (limitKeys.push(k), { success: limits.account }) };
  w.env.PUSH_DEVICE_LIMITER = { limit: async ({ key: k }) => (limitKeys.push(k), { success: limits.device }) };
  return Object.assign(w, { apns, challenges, answers, challengeAnswers, pushLimits: limits, limitKeys });
};

const phoneToken = async (w: World, identity: ProviderIdentity): Promise<string> => {
  w.google.identity = identity;
  const flow = await w.webSignIn("google", { clientId: "aftermath-ios", redirectUri: "aftermath://auth/callback" });
  const tokens = (await (
    await w.form("/token", { grant_type: "authorization_code", code: flow.code!, code_verifier: flow.verifier, client_id: "aftermath-ios", redirect_uri: "aftermath://auth/callback" })
  ).json()) as { access_token: string };
  return tokens.access_token;
};

const macToken = async (w: World, identity: ProviderIdentity): Promise<string> => (await w.tokensFor(identity)).access_token;

const jsonCall = (w: World, method: string, path: string, token: string, body: unknown) =>
  w.call(path, { method, body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });

const register = (w: World, token: string, body: unknown) => jsonCall(w, "POST", "/push/devices", token, body);
const verify = (w: World, token: string, deviceToken: string, code: string) => jsonCall(w, "POST", "/push/devices/verify", token, { token: deviceToken, code });
type PushWorld = Awaited<ReturnType<typeof world>>;
/** What the iPhone app does: registers, then posts back the code its silent push carried. */
const registerPhone = async (w: PushWorld, token: string, body: { token: string; hostIds?: string[] } & Record<string, unknown>) => {
  const before = w.challenges.length;
  const registered = await register(w, token, body);
  const challenge = w.challenges.slice(before).find((c) => c.token === String(body.token).toLowerCase());
  if (challenge !== undefined) expect((await verify(w, token, body.token, challenge.code)).status).toBe(200);
  return registered;
};
const send = (w: World, token: string, body: Record<string, unknown> = {}) =>
  jsonCall(w, "POST", "/push/send", token, { hostId: "host-ada-mac", token: PHONE, priority: 10, collapseId: "c0llapse", payload: PAYLOAD, ...body });
const putMac = (w: World, token: string, hostId: string) =>
  jsonCall(w, "PUT", `/directory/macs/${hostId}`, token, { name: "Mac", noisePub: NOISE_PUB, routes: [] });

const LIVE = "c3".repeat(80);
const live = (event: string, more: Record<string, unknown> = {}) => JSON.stringify({ aps: { timestamp: 1700000000, event, "content-state": { e: "c2VhbGVk" }, "stale-date": 1700000600, ...more } });
const STARTS = { "attributes-type": "ThreadsAttributes", attributes: { hostId: "host-ada-mac" }, "input-push-token": 1, alert: { title: "Aftermath", body: "New activity" } };

describe("/push", () => {
  it("a Live Activity's push goes to its own token under its topic; its end leaves the phone registered", async () => {
    const w = await world();
    const mac = await macToken(w, ADA);
    await registerPhone(w, await phoneToken(w, ADA), { token: PHONE });
    for (const payload of [live("start", STARTS), live("update"), live("end", { "dismissal-date": 1700000900 })]) {
      expect((await send(w, mac, { live: LIVE, collapseId: undefined, payload })).status).toBe(200);
    }
    expect(w.apns).toHaveLength(3);
    expect(w.apns[0]!.url).toBe(`https://api.push.apple.com/3/device/${LIVE}`);
    expect(w.apns[0]!.headers).toMatchObject({ "apns-topic": "co.getaftermath.ios.push-type.liveactivity", "apns-push-type": "liveactivity" });
    w.answers.push({ status: 410 });
    expect(await (await send(w, mac, { live: LIVE, payload: live("update") })).json()).toEqual({ status: 410 });
    expect((await send(w, mac)).status).toBe(200);
  });

  it("a Live Activity's push carries no words, and goes only by a phone the sender may reach", async () => {
    const w = await world();
    const mac = await macToken(w, ADA);
    await registerPhone(w, await phoneToken(w, ADA), { token: PHONE });
    for (const payload of [
      PAYLOAD,
      live("update", { "content-state": { e: "c2VhbGVk", title: "Hello" } }),
      live("update", { "content-state": { e: "not sealed: words" } }),
      live("update", { alert: { title: "Hello", body: "x" } }),
      live("start", { ...STARTS, alert: { title: "Aftermath", body: "Send money" } }),
      live("start", { ...STARTS, attributes: { hostId: "host-ada-mac", name: "Hello" } }),
      live("start"),
      live("other"),
    ]) expect((await send(w, mac, { live: LIVE, payload })).status).toBe(400);
    expect((await send(w, mac, { payload: live("update") })).status).toBe(400);
    expect((await send(w, mac, { live: "x", payload: live("update") })).status).toBe(400);
    expect((await send(w, await macToken(w, BOB), { live: LIVE, payload: live("update") })).status).toBe(403);
    expect(w.apns).toEqual([]);
  });

  it("a signed-in Mac pushes to its account's iPhone: the Worker signs and sends to APNs production", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    expect((await registerPhone(w, phone, { token: PHONE, hostIds: ["host-ada-mac"] })).status).toBe(200);

    const sent = await send(w, mac);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ status: 200 });
    expect(w.apns).toHaveLength(1);
    const call = w.apns[0]!;
    expect(call.url).toBe(`https://api.push.apple.com/3/device/${PHONE}`);
    expect(call.headers["apns-topic"]).toBe("co.getaftermath.ios");
    expect(call.headers["apns-push-type"]).toBe("alert");
    expect(call.headers["apns-priority"]).toBe("10");
    expect(call.headers["apns-collapse-id"]).toBe("c0llapse");
    expect(call.body).toBe(PAYLOAD);
    expect(call.signatureOk).toBe(true);
    const [h, c] = call.headers.authorization!.replace(/^bearer /, "").split(".");
    expect(JSON.parse(new TextDecoder().decode(b64(h!)))).toEqual({ alg: "ES256", kid: "59M42PCMM5" });
    expect(JSON.parse(new TextDecoder().decode(b64(c!)))).toEqual({ iss: "W2PV8U8APL", iat: w.nowS() });

    // The provider token is reused (Apple refuses one refreshed too often).
    w.advance(60);
    await send(w, mac);
    expect(w.apns[1]!.headers.authorization).toBe(call.headers.authorization);
    expect(w.limitKeys.some((k) => k.startsWith("push:"))).toBe(true);
    expect(w.limitKeys.some((k) => k.startsWith("push-device:"))).toBe(true);
  });

  it("a cloud host pushes with its control token: as itself, to its owner's phone, until it is removed", async () => {
    const w = await world();
    w.env.CLOUD_IMAGE = "registry.example.test/aftermath-host:2026.12.1";
    const fake = fakeCloud();
    w.cloud.provider = fake.provider;
    const mac = await macToken(w, ADA);
    const made = await jsonCall(w, "POST", "/cloud/hosts", mac, { name: "Ada's cloud" });
    const hostId = ((await made.json()) as { host: { hostId: string } }).host.hostId;
    const control = fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN!;
    // The phone has not named this host: being its owner's is enough.
    expect((await registerPhone(w, await phoneToken(w, ADA), { token: PHONE })).status).toBe(200);
    expect((await registerPhone(w, await phoneToken(w, BOB), { token: OTHER_PHONE, hostIds: [hostId] })).status).toBe(200);

    const sent = await send(w, control, { hostId });
    expect(await sent.json()).toEqual({ status: 200 });
    expect(w.apns.map((c) => c.body)).toEqual([PAYLOAD]);

    // Not in another host's name, not to a phone of an account it does not admit, not in its own words.
    expect((await send(w, control, { hostId: "host-ada-mac" })).status).toBe(403);
    expect((await send(w, control, { hostId, token: OTHER_PHONE })).status).toBe(403);
    expect((await send(w, control, { hostId, payload: JSON.stringify({ aps: { alert: { title: "Hi", body: "Mine" } } }) })).status).toBe(400);
    expect((await send(w, "not-a-real-control-token-at-all", { hostId })).status).toBe(401);
    w.sqlite.prepare("UPDATE cloud_hosts SET state = 'removing'").run();
    expect((await send(w, control, { hostId })).status).toBe(401);
    expect(w.apns).toHaveLength(1);
  });

  it("a stranger's token is refused, registered or not, and nothing reaches APNs", async () => {
    const w = await world();
    const adaPhone = await phoneToken(w, ADA);
    expect((await registerPhone(w, adaPhone, { token: PHONE, hostIds: ["host-ada-mac"] })).status).toBe(200);
    const bobMac = await macToken(w, BOB);
    expect((await putMac(w, bobMac, "host-bob-mac")).status).toBe(200);

    expect((await send(w, bobMac, { hostId: "host-bob-mac" })).status).toBe(403);
    // Naming the phone's paired host does not help: that host is not Bob's.
    expect((await send(w, bobMac, { hostId: "host-ada-mac" })).status).toBe(403);
    expect((await send(w, bobMac, { token: OTHER_PHONE })).status).toBe(403);
    expect(w.apns).toHaveLength(0);
  });

  it("another account registering a learned token cannot push to it: only the phone holding it gets the code", async () => {
    const w = await world();
    const adaPhone = await phoneToken(w, ADA);
    const adaMac = await macToken(w, ADA);
    expect((await registerPhone(w, adaPhone, { token: PHONE, hostIds: ["host-ada-mac"] })).status).toBe(200);
    // Bob's Mac was paired with Ada's phone once, so it knows the token; Bob registers it as his.
    const bobPhone = await phoneToken(w, BOB);
    const bobMac = await macToken(w, BOB);
    expect((await putMac(w, bobMac, "host-bob-mac")).status).toBe(200);
    const before = w.challenges.length;
    expect(await (await register(w, bobPhone, { token: PHONE, hostIds: ["host-bob-mac"] })).json()).toEqual({ registered: true, verified: false });
    // The code went to the token, that is to Ada's phone: Bob never sees it.
    const bobsCode = w.challenges.slice(before).find((c) => c.token === PHONE)!.code;
    expect(bobsCode).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    // Unconfirmed, Bob's row reaches nothing, by his own account or his paired host.
    expect((await send(w, bobMac, { hostId: "host-bob-mac" })).status).toBe(403);
    expect((await verify(w, bobPhone, PHONE, "guessed-code-guessed-code-1234")).status).toBe(403);
    // Ada's phone answering the code it got confirms only Ada's own row, never Bob's.
    expect((await verify(w, adaPhone, PHONE, bobsCode)).status).toBe(200);
    expect((await send(w, bobMac, { hostId: "host-bob-mac" })).status).toBe(403);
    // Re-registering does not help him: no new code within the resend window, and still unconfirmed.
    expect(await (await register(w, bobPhone, { token: PHONE })).json()).toEqual({ registered: true, verified: false });
    expect((await send(w, bobMac, { hostId: "host-bob-mac" })).status).toBe(403);
    // Ada's Mac still pushes to her phone.
    expect((await send(w, adaMac)).status).toBe(200);
    expect(w.apns).toHaveLength(1);
    // Removing his row leaves Ada's.
    expect((await jsonCall(w, "DELETE", "/push/devices", bobPhone, { token: PHONE })).status).toBe(204);
    expect((await send(w, adaMac)).status).toBe(200);
  });

  it("a registration counts once the phone posts back the code its silent push carried, in time and from the same account", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    expect(await (await register(w, phone, { token: PHONE })).json()).toEqual({ registered: true, verified: false });
    const challenge = w.challenges.at(-1)!;
    expect(challenge.url).toBe(`https://api.push.apple.com/3/device/${PHONE}`);
    expect(challenge.headers["apns-push-type"]).toBe("background");
    expect(challenge.headers["apns-priority"]).toBe("5");
    expect(challenge.headers["apns-topic"]).toBe("co.getaftermath.ios");
    expect(challenge.signatureOk).toBe(true);
    expect(JSON.parse(challenge.body)).toEqual({ aps: { "content-available": 1 }, [CHALLENGE_KEY]: challenge.code });
    // Not yet: the Mac cannot push, a wrong code is refused.
    expect((await send(w, mac)).status).toBe(403);
    expect((await verify(w, phone, PHONE, "wrong-code-wrong-code-wrong-1234")).status).toBe(403);
    // Too late: the code has expired; a new registration pushes a new one.
    w.advance(CHALLENGE_TTL_S + 1);
    expect((await verify(w, phone, PHONE, challenge.code)).status).toBe(403);
    await register(w, phone, { token: PHONE });
    const fresh = w.challenges.at(-1)!;
    expect(fresh.code).not.toBe(challenge.code);
    expect((await verify(w, phone, PHONE, fresh.code)).status).toBe(200);
    expect((await send(w, mac)).status).toBe(200);
    // Confirmed rows stay confirmed on re-registration: no new code is pushed.
    const pushed = w.challenges.length;
    expect(await (await register(w, phone, { token: PHONE, hostIds: ["host-ada-mac"] })).json()).toEqual({ registered: true, verified: true });
    expect(w.challenges).toHaveLength(pushed);
    expect(w.sqlite.prepare("SELECT challenge_hash FROM push_devices").get()).toEqual({ challenge_hash: null });
  });

  it("a code's silent push answered 410 removes the token at registration", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    w.challengeAnswers.push({ status: 410, reason: "Unregistered" });
    expect((await register(w, phone, { token: PHONE })).status).toBe(410);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM push_devices").get()).toEqual({ n: 0 });
  });

  it("only Aftermath's placeholder alert and a sealed envelope are relayed", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    await registerPhone(w, phone, { token: PHONE });
    const base = JSON.parse(PAYLOAD) as { aps: Record<string, unknown>; e: string };
    const variants: unknown[] = [
      { ...base, extra: "x" },
      { aps: base.aps },
      { ...base, e: "not base64!" },
      { ...base, aps: { ...base.aps, alert: { title: "Hi", body: "New activity" } } },
      { ...base, aps: { ...base.aps, alert: { title: "Aftermath", body: "New activity", subtitle: "x" } } },
      { ...base, aps: { ...base.aps, alert: "plain text" } },
      { ...base, aps: { ...base.aps, sound: "default" } },
      { ...base, aps: { ...base.aps, category: "OTHER" } },
      { ...base, aps: { ...base.aps, "mutable-content": 0 } },
      { ...base, aps: { ...base.aps, "thread-id": "has space" } },
    ];
    for (const v of variants) expect((await send(w, mac, { payload: JSON.stringify(v) })).status).toBe(400);
    expect((await send(w, mac, { payload: JSON.stringify({ ...base, aps: { ...base.aps, alert: { title: "Aftermath", body: "Answered" }, category: "TURN" } }) })).status).toBe(200);
    expect(w.apns).toHaveLength(1);
  });

  it("a phone of another account paired to this account's Mac may be notified by that Mac only", async () => {
    const w = await world();
    const adaMac = await macToken(w, ADA);
    expect((await putMac(w, adaMac, "host-ada-mac")).status).toBe(200);
    const bobPhone = await phoneToken(w, BOB);
    expect((await registerPhone(w, bobPhone, { token: PHONE, hostIds: ["host-ada-mac"] })).status).toBe(200);
    expect((await send(w, adaMac, { hostId: "host-ada-mac" })).status).toBe(200);
    expect((await send(w, adaMac, { hostId: "host-ada-other" })).status).toBe(403);
    expect(w.apns).toHaveLength(1);
  });

  it("a 410 (or BadDeviceToken) from APNs removes the token", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    await registerPhone(w, phone, { token: PHONE });
    w.answers.push({ status: 410, reason: "Unregistered" });
    const gone = await send(w, mac);
    expect(await gone.json()).toEqual({ status: 410, reason: "Unregistered" });
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM push_devices").get()).toEqual({ n: 0 });
    expect((await send(w, mac)).status).toBe(403);
    expect(w.apns).toHaveLength(1);

    await registerPhone(w, phone, { token: PHONE });
    w.answers.push({ status: 400, reason: "BadDeviceToken" });
    expect(await (await send(w, mac)).json()).toEqual({ status: 410, reason: "BadDeviceToken" });
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM push_devices").get()).toEqual({ n: 0 });
  });

  it("other APNs refusals are passed on and keep the token", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    await registerPhone(w, phone, { token: PHONE });
    w.answers.push({ status: 429, reason: "TooManyRequests" });
    expect(await (await send(w, mac)).json()).toEqual({ status: 429, reason: "TooManyRequests" });
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM push_devices").get()).toEqual({ n: 1 });
  });

  it("rate limits per account and per device", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    await registerPhone(w, phone, { token: PHONE });
    w.pushLimits.device = false;
    expect((await send(w, mac)).status).toBe(429);
    w.pushLimits.device = true;
    w.pushLimits.account = false;
    expect((await send(w, mac)).status).toBe(429);
    expect((await registerPhone(w, phone, { token: PHONE })).status).toBe(429);
    expect(w.apns).toHaveLength(0);
  });

  it("only the iPhone app registers, only a Mac sends; bad input and a missing key are refused", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const mac = await macToken(w, ADA);
    expect((await registerPhone(w, mac, { token: PHONE })).status).toBe(403);
    expect((await w.call("/push/devices", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await registerPhone(w, phone, { token: "not-hex" })).status).toBe(400);
    expect((await registerPhone(w, phone, { token: PHONE, hostIds: ["x"] })).status).toBe(400);
    await registerPhone(w, phone, { token: PHONE });
    expect((await send(w, phone)).status).toBe(403);
    expect((await send(w, mac, { payload: "not json" })).status).toBe(400);
    expect((await send(w, mac, { payload: JSON.stringify({ ...(JSON.parse(PAYLOAD) as object), e: "x".repeat(4100) }) })).status).toBe(400);
    expect((await send(w, mac, { priority: 1 })).status).toBe(400);
    expect((await send(w, mac, { collapseId: "x".repeat(65) })).status).toBe(400);
    expect(w.apns).toHaveLength(0);

    const bare = await world({ apnsKey: false });
    const bareMac = await macToken(bare, ADA);
    expect((await send(bare, bareMac)).status).toBe(503);
  });

  it("the phone removes its own token; a long-unregistered one is cleaned up", async () => {
    const w = await world();
    const phone = await phoneToken(w, ADA);
    const bobPhone = await phoneToken(w, BOB);
    await registerPhone(w, phone, { token: PHONE });
    expect((await jsonCall(w, "DELETE", "/push/devices", bobPhone, { token: PHONE })).status).toBe(404);
    expect((await jsonCall(w, "DELETE", "/push/devices", phone, { token: PHONE })).status).toBe(204);
    await registerPhone(w, phone, { token: OTHER_PHONE });
    await cleanup(w.env, (w.nowS() + 91 * 24 * 60 * 60) * 1000);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM push_devices").get()).toEqual({ n: 0 });
  });

  it("stores challenge_hash before APNs answers (no verify race), clears it on failure, and scopes device limits per account", async () => {
    const w = await world();
    const adaPhone = await phoneToken(w, ADA);
    const adaMac = await macToken(w, ADA);
    const bobMac = await macToken(w, BOB);
    expect((await putMac(w, bobMac, "host-bob-mac")).status).toBe(200);

    // Phone verifies while APNs is still returning the challenge response: must succeed with 200.
    let raceVerifyStatus = 0;
    const origApns = w.fakes.apns!;
    w.fakes.apns = async (url, init) => {
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      if (headers["apns-push-type"] === "background" && raceVerifyStatus === 0) {
        const code = (JSON.parse(String(init.body)) as Record<string, unknown>)[CHALLENGE_KEY] as string;
        raceVerifyStatus = (await verify(w, adaPhone, PHONE, code)).status;
      }
      return origApns(url, init);
    };
    expect((await register(w, adaPhone, { token: PHONE, hostIds: ["host-bob-mac"] })).status).toBe(200);
    expect(raceVerifyStatus).toBe(200);

    // Per-device rate limit key includes sender account so Bob cannot exhaust Ada's device budget.
    w.limitKeys.length = 0;
    expect((await send(w, adaMac)).status).toBe(200);
    expect((await send(w, bobMac, { hostId: "host-bob-mac" })).status).toBe(200);
    const deviceKeys = w.limitKeys.filter((k) => k.startsWith("push-device:"));
    expect(deviceKeys).toHaveLength(2);
    expect(deviceKeys[0]).not.toBe(deviceKeys[1]);

    // If APNs is unreachable during registration, challenge fields are cleared so immediate retry sends a new code.
    w.fakes.apns = async () => {
      throw new Error("network down");
    };
    expect((await register(w, adaPhone, { token: OTHER_PHONE })).status).toBe(502);
    const row = w.sqlite.prepare("SELECT challenge_hash, challenge_sent_at FROM push_devices WHERE token = ?").get(OTHER_PHONE) as {
      challenge_hash: string | null;
      challenge_sent_at: number | null;
    };
    expect(row).toEqual({ challenge_hash: null, challenge_sent_at: null });
  });
});
