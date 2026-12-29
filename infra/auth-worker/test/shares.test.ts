import { describe, expect, it } from "vite-plus/test";
import type { Bucket } from "../src/env.js";
import { FLOW_COOKIE } from "../src/providers.js";
import { fakeCloud } from "./fake-cloud.js";
import { ISSUER, setup } from "./harness.js";

const SHARE = "https://share.example.test";
const enc = new TextEncoder();

const bucket = () => {
  const objects = new Map<string, Uint8Array>();
  const r2: Bucket = {
    put: async (key, value) => void objects.set(key, value.slice()),
    get: async (key, { range }) => {
      const all = objects.get(key);
      return all === undefined ? null : { body: new Response(all.slice(range.offset, range.offset + range.length)).body! };
    },
    delete: async (key) => void objects.delete(key),
  };
  return { objects, r2 };
};

const world = async () => {
  const store = bucket();
  const w = await setup({ SHARES: store.r2, SHARE_URL: SHARE, AUTH_URL: ISSUER });
  return { ...w, objects: store.objects };
};
type World = Awaited<ReturnType<typeof world>>;

const upload = (files: Record<string, string>, more: Record<string, unknown> = {}): Uint8Array => {
  const parts = Object.entries(files).map(([path, text]) => ({ path, bytes: enc.encode(text) }));
  const manifest = enc.encode(`${JSON.stringify({ kind: "page", title: "Report", files: parts.map((p) => ({ path: p.path, size: p.bytes.byteLength })), ...more })}\n`);
  return new Uint8Array([manifest, ...parts.map((p) => p.bytes)].flatMap((b) => [...b]));
};
const PAGE = { "index.html": "<h1>ünïcode</h1>", "css/a b.css": "h1{}" };

const api = (w: World, method: string, path: string, token: string, body?: Uint8Array) =>
  w.call(path, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: body as BodyInit }) });
const share = async (w: World, token: string, body = upload(PAGE)): Promise<{ id: string; url: string }> => {
  const r = await api(w, "POST", "/shares", token, body);
  expect(r.status).toBe(200);
  return r.json() as Promise<{ id: string; url: string }>;
};
const setCookie = (r: Response, name: string): string => new RegExp(`${name}=([^;]*)`).exec(r.headers.get("set-cookie") ?? "")?.[1] ?? "";

/** Opens the link in a browser with no session and signs in with Google; the session cookie. */
const openAndSignIn = async (w: World, url: string) => {
  const first = await w.call(url);
  expect(first.status).toBe(303);
  const authorize = new URL(first.headers.get("location")!);
  expect(authorize.origin).toBe(ISSUER);
  const login = `__Host-aftermath-share-login=${setCookie(first, "__Host-aftermath-share-login")}`;
  expect(await (await w.call(authorize.pathname + authorize.search)).text()).toContain("Someone shared an artifact with you");
  const started = await w.call(`${authorize.pathname}${authorize.search}&provider=google`);
  const to = new URL(started.headers.get("location")!);
  w.google.nonce = to.searchParams.get("nonce")!;
  w.google.challenge = to.searchParams.get("code_challenge")!;
  const back = await w.call(`/callback/google?code=google-code&state=${encodeURIComponent(to.searchParams.get("state")!)}`, { headers: { cookie: `${FLOW_COOKIE}=${setCookie(started, FLOW_COOKIE)}` } });
  const landed = back.headers.get("location")!;
  expect(landed.startsWith(`${SHARE}/callback?`)).toBe(true);
  return { landed, login };
};
const session = async (w: World, url: string): Promise<string> => {
  const { landed, login } = await openAndSignIn(w, url);
  const done = await w.call(landed, { headers: { cookie: login } });
  expect(done.status).toBe(303);
  expect(done.headers.get("location")).toBe(new URL(url).pathname);
  return `__Host-aftermath-share=${setCookie(done, "__Host-aftermath-share")}`;
};
const frames = (html: string): string[] => [...html.matchAll(/<iframe[^>]* src="([^"]+)"/g)].map((m) => `${SHARE}${m[1]}`);

describe("shared artifacts", () => {
  it("a person's own cloud host shares in their name with its control token, until it is removed", async () => {
    const w = await world();
    w.env.CLOUD_IMAGE = "registry.example.test/aftermath-host:2026.12.1";
    const fake = fakeCloud();
    w.cloud.provider = fake.provider;
    const tokenOf = async (sub: string) => (await w.tokensFor({ sub, email: `${sub}@example.com`, email_verified: true })).access_token;
    const [ada, bob] = [await tokenOf("ada"), await tokenOf("bob")];
    const made = await w.call("/cloud/hosts", { method: "POST", headers: { authorization: `Bearer ${ada}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Ada's cloud" }) });
    expect(made.ok).toBe(true);
    const control = fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN!;
    const { id } = await share(w, control);
    // The same link from her Mac; nobody else's.
    expect((await api(w, "GET", `/shares/${id}`, ada)).status).toBe(200);
    expect((await api(w, "GET", `/shares/${id}`, bob)).status).not.toBe(200);
    const { id: bobs } = await share(w, bob);
    expect((await api(w, "GET", `/shares/${bobs}`, control)).status).not.toBe(200);
    expect((await api(w, "POST", "/shares", "not-a-real-control-token-at-all", upload(PAGE))).status).toBe(401);
    // A team's host shares in nobody's name.
    w.sqlite.prepare("UPDATE cloud_hosts SET owner_kind = 'team'").run();
    expect((await api(w, "POST", "/shares", control, upload(PAGE))).status).toBe(401);
    w.sqlite.prepare("UPDATE cloud_hosts SET owner_kind = 'account', state = 'removing'").run();
    expect((await api(w, "POST", "/shares", control, upload(PAGE))).status).toBe(401);
  });

  it("a link asks for a sign-in, then shows the page in a sandboxed frame with its files", async () => {
    const w = await world();
    const { access_token } = await w.tokensFor();
    const { url } = await share(w, access_token);
    const cookie = await session(w, url);
    const page = await w.call(url, { headers: { cookie } });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('sandbox="allow-scripts allow-forms"');
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const [src] = frames(html);
    const file = await w.call(src!, { headers: { "sec-fetch-dest": "iframe" } });
    expect(await file.text()).toBe(PAGE["index.html"]);
    const csp = file.headers.get("content-security-policy")!;
    expect(csp).toContain("sandbox allow-scripts allow-forms;");
    expect(csp).not.toMatch(/https:(;| |$)/);
    expect(await (await w.call(src!.replace("index.html", "css/a%20b.css"))).text()).toBe("h1{}");
    expect((await w.call(src!.replace("index.html", "nope.css"))).status).toBe(404);
    // Opened as a page of its own it would speak for Aftermath's address.
    expect((await w.call(src!, { headers: { "sec-fetch-dest": "document" } })).status).toBe(404);
    w.advance(8 * 24 * 60 * 60);
    expect((await w.call(url, { headers: { cookie } })).status, "the session ends after a week").toBe(303);
    expect((await w.call(src!)).status, "and the files' URL after an hour").toBe(404);
  });

  it("a design shows each screen at its place, names escaped", async () => {
    const w = await world();
    const { access_token } = await w.tokensFor();
    const screen = { name: "<b>Cart", x: -10, y: 5, width: 390, height: 844 };
    const { url } = await share(w, access_token, upload({ "a.html": "A", "b.html": "B" }, { kind: "design", screens: [{ ...screen, file: "a.html" }, { ...screen, name: "Pay", x: 440, file: "b.html" }] }));
    const html = await (await w.call(url, { headers: { cookie: await session(w, url) } })).text();
    expect(html).toContain("&lt;b&gt;Cart");
    expect(html).toContain("left:498px;top:48px;width:390px;height:844px");
    expect(await Promise.all(frames(html).map(async (f) => (await w.call(f)).text()))).toEqual(["A", "B"]);
  });

  it("a new version keeps the link and drops the old files; ending it ends open pages too", async () => {
    const w = await world();
    const { access_token } = await w.tokensFor();
    const { id, url } = await share(w, access_token);
    const cookie = await session(w, url);
    const [before] = frames(await (await w.call(url, { headers: { cookie } })).text());
    expect(((await (await api(w, "PUT", `/shares/${id}`, access_token, upload({ "index.html": "two" }))).json()) as { url: string }).url).toBe(url);
    expect(w.objects.size).toBe(1);
    expect((await w.call(before!)).status).toBe(404);
    const [after] = frames(await (await w.call(url, { headers: { cookie } })).text());
    expect(await (await w.call(after!)).text()).toBe("two");
    expect((await api(w, "DELETE", `/shares/${id}`, access_token)).status).toBe(200);
    expect(w.objects.size).toBe(0);
    expect((await w.call(after!)).status).toBe(404);
    expect((await w.call(url, { headers: { cookie } })).status).toBe(404);
  });

  it("only the account that made a link changes or ends it; no token, no share", async () => {
    const w = await world();
    const mine = await w.tokensFor();
    const { id } = await share(w, mine.access_token);
    const other = await w.tokensFor({ sub: "g-2", email: "bo@example.com", email_verified: true });
    expect((await api(w, "PUT", `/shares/${id}`, other.access_token, upload(PAGE))).status).toBe(403);
    expect((await api(w, "DELETE", `/shares/${id}`, other.access_token)).status).toBe(403);
    expect((await api(w, "POST", "/shares", "nope", upload(PAGE))).status).toBe(401);
    expect(w.objects.size).toBe(1);
  });

  it("refuses a body that is not what its manifest says", async () => {
    const w = await world();
    const { access_token } = await w.tokensFor();
    for (const [why, body] of [
      ["no manifest", enc.encode("hello")],
      ["sizes", new Uint8Array([...upload(PAGE), 1])],
      ["a way out of the folder", upload({ "index.html": "", "../x": "" })],
      ["no index.html", upload({ "a.html": "" })],
      ["a screen without its file", upload({ "a.html": "" }, { kind: "design", screens: [{ file: "b.html", name: "B", x: 0, y: 0, width: 1, height: 1 }] })],
      ["style in a number", upload({ "a.html": "" }, { kind: "design", screens: [{ file: "a.html", name: "B", x: "0;x", y: 0, width: 1, height: 1 }] })],
    ] as const) {
      expect((await api(w, "POST", "/shares", access_token, body)).status, why).toBe(400);
    }
    expect(w.objects.size).toBe(0);
  });

  it("the hosts stay apart, and a share sign-in gives no tokens", async () => {
    const w = await world();
    const { access_token } = await w.tokensFor();
    const { id, url } = await share(w, access_token);
    expect((await w.call(`/${id}`)).status).toBe(404);
    for (const path of ["/authorize", "/token", "/jwks", "/shares"]) expect((await w.call(`${SHARE}${path}`)).status, path).toBe(404);
    const { landed } = await openAndSignIn(w, url);
    const code = new URL(landed).searchParams.get("code")!;
    const asShare = await w.exchange(code, "x".repeat(43), { clientId: "aftermath-share", redirectUri: `${SHARE}/callback` });
    expect(asShare.status).toBe(401);
    // Back in another browser (no login cookie): a way to start again, no session.
    const elsewhere = await w.call(landed);
    expect(elsewhere.status).toBe(400);
    expect(await elsewhere.text()).toContain(`href="/${id}"`);
    expect(elsewhere.headers.get("set-cookie")).toBeNull();
  });

  it("without a bucket sharing is off", async () => {
    const w = await setup();
    const { access_token } = await w.tokensFor();
    expect((await w.call("/shares", { method: "POST", headers: { authorization: `Bearer ${access_token}` }, body: "x" })).status).toBe(503);
  });
});

describe("who a link opens for", () => {
  const sharing = async (w: World, token: string, id: string, change?: Record<string, unknown>) => {
    const r = await api(w, change === undefined ? "GET" : "PATCH", `/shares/${id}`, token, change === undefined ? undefined : enc.encode(JSON.stringify(change)));
    return { status: r.status, ...((await r.json()) as { access?: string; teamId?: string | null; people?: string[]; teams?: { id: string; name: string }[]; unsent?: string[] }) };
  };
  const ADA = { sub: "g-1", email: "ada@example.com", email_verified: true };
  const BO = { sub: "g-2", email: "bo@example.com", email_verified: true };
  const as = async (w: World, url: string, who: typeof ADA): Promise<string> => {
    w.google.identity = who;
    return session(w, url);
  };
  const opened = async (w: World, url: string, cookie = ""): Promise<number> => (await w.call(url, { headers: { cookie } })).status;
  const start = async () => {
    const w = await world();
    const { access_token } = await w.tokensFor(ADA);
    const made = await share(w, access_token, upload(PAGE, { access: "invited" }));
    return { w, token: access_token, ...made, ada: await as(w, made.url, ADA), bo: await as(w, made.url, BO) };
  };

  it("a new link opens for its owner alone; a link made before the choice for anyone signed in", async () => {
    const { w, token, id, url, ada, bo } = await start();
    expect(await sharing(w, token, id)).toMatchObject({ access: "invited", people: [], teams: [] });
    expect([await opened(w, url, ada), await opened(w, url, bo), await opened(w, url)]).toEqual([200, 403, 303]);
    const refused = await (await w.call(url, { headers: { cookie: bo } })).text();
    expect(refused).toContain("bo@example.com");
    expect(refused).not.toContain("Report");
    expect(refused).toContain(`href="/${id}?switch=1"`);
    expect(await opened(w, `${url}?switch=1`, bo)).toBe(303);
    const old = await share(w, token);
    expect((await sharing(w, token, old.id)).access).toBe("account");
    expect(await opened(w, old.url, bo)).toBe(200);
  });

  it("invites by verified email, once per person, and taking someone out closes their open page", async () => {
    const { w, token, id, url, bo } = await start();
    const eve = await as(w, url, { sub: "g-3", email: "cy@example.com", email_verified: false });
    w.mail.length = 0;
    expect(await sharing(w, token, id, { add: [" Bo@Example.com ", "cy@example.com"] })).toMatchObject({ people: ["bo@example.com", "cy@example.com"], unsent: [] });
    expect(w.mail.map((m) => m.to)).toEqual(["bo@example.com", "cy@example.com"]);
    expect(w.mail[0]!.text).toContain(url);
    await sharing(w, token, id, { add: ["bo@example.com"] });
    expect(w.mail.length).toBe(2);
    expect([await opened(w, url, bo), await opened(w, url, eve)]).toEqual([200, 403]);
    const [src] = frames(await (await w.call(url, { headers: { cookie: bo } })).text());
    expect((await w.call(src!)).status).toBe(200);
    expect((await sharing(w, token, id, { remove: ["bo@example.com"] })).people).toEqual(["cy@example.com"]);
    expect([await opened(w, url, bo), (await w.call(src!)).status]).toEqual([403, 404]);
  });

  it("an organization's members get in while they are members; only one of the owner's own", async () => {
    const { w, token, id, url, bo } = await start();
    const other = await w.tokensFor(BO);
    const team = async (t: string, name: string): Promise<string> =>
      ((await (await w.call("/cloud/teams", { method: "POST", headers: { authorization: `Bearer ${t}` }, body: JSON.stringify({ name }) })).json()) as { team: { teamId: string } }).team.teamId;
    const acme = await team(token, "Acme");
    const theirs = await team(other.access_token, "Theirs");
    expect((await sharing(w, token, id, { access: "team", teamId: theirs })).status).toBe(400);
    expect((await sharing(w, token, id, { access: "team" })).status).toBe(400);
    expect(await sharing(w, token, id, { access: "team", teamId: acme })).toMatchObject({ access: "team", teamId: acme, teams: [{ id: acme, name: "Acme" }] });
    expect(await opened(w, url, bo)).toBe(403);
    const boId = (w.sqlite.prepare("SELECT account_id AS id FROM identities WHERE email = 'bo@example.com'").get() as { id: string }).id;
    w.sqlite.prepare("INSERT INTO team_members (team_id, account_id, permissions, created_at) VALUES (?, ?, 'project.read', 1)").run(acme, boId);
    expect(await opened(w, url, bo)).toBe(200);
    const [src] = frames(await (await w.call(url, { headers: { cookie: bo } })).text());
    expect((await w.call(src!)).status).toBe(200);
    w.sqlite.prepare("DELETE FROM team_members WHERE team_id = ? AND account_id = ?").run(acme, boId);
    // The page they still have open, too.
    expect([await opened(w, url, bo), (await w.call(src!)).status]).toEqual([403, 404]);
  });

  it("a link for anyone needs no sign-in; an update keeps who it opens for", async () => {
    const { w, token, id, url } = await start();
    await sharing(w, token, id, { access: "anyone" });
    const page = await w.call(url);
    expect(page.status).toBe(200);
    expect(await (await w.call(frames(await page.text())[0]!)).text()).toBe(PAGE["index.html"]);
    await api(w, "PUT", `/shares/${id}`, token, upload(PAGE, { access: "invited" }));
    expect(await opened(w, url)).toBe(200);
    await sharing(w, token, id, { access: "invited" });
    expect(await opened(w, url)).toBe(303);
  });

  it("an invitation says who shared it, from a verified address only, and never leads with the owner's text", async () => {
    const { w, token } = await start();
    const long = `Your account is suspended <b>${"x".repeat(200)}`;
    const { id } = await share(w, token, upload(PAGE, { title: long, access: "invited" }));
    w.mail.length = 0;
    await sharing(w, token, id, { add: ["cy@example.com"] });
    expect(w.mail[0]!.html).toContain(">ada@example.com shared an artifact with you</h1>");
    expect(w.mail[0]!.html).not.toContain("<b>");
    expect(w.mail[0]!.subject.length).toBeLessThan(130);
    w.sqlite.prepare("UPDATE accounts SET email_verified = 0 WHERE email = 'ada@example.com'").run();
    await sharing(w, token, id, { add: ["di@example.com"] });
    expect(w.mail[1]!.subject).toMatch(/^Someone shared/);
    expect(w.mail[1]!.text + w.mail[1]!.html).not.toContain("ada@example.com");
  });

  it("is the owner's to read and change, checked, and limited in emails", async () => {
    const { w, token, id } = await start();
    const other = await w.tokensFor(BO);
    expect((await sharing(w, other.access_token, id)).status).toBe(403);
    expect((await sharing(w, other.access_token, id, { access: "anyone" })).status).toBe(403);
    for (const bad of [{ access: "all" }, { add: ["nope"] }, { add: "bo@example.com" }, { remove: [1] }]) expect((await sharing(w, token, id, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await sharing(w, token, id)).access).toBe("invited");
    const sent: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      sent.push((await sharing(w, token, id, { add: ["cy@example.com"] })).unsent!.length === 0);
      await sharing(w, token, id, { remove: ["cy@example.com"] });
    }
    expect(sent).toEqual([true, true, true, true, true, false]);
    const crowd = Array.from({ length: 100 }, (_, i) => `p${i}@example.com`);
    expect((await sharing(w, token, id, { add: crowd })).unsent!.length).toBe(5);
    expect((await sharing(w, token, id, { add: ["one-more@example.com"] })).status).toBe(409);
    expect((await api(w, "DELETE", `/shares/${id}`, token)).status).toBe(200);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM share_people").get()!.n).toBe(0);
  });
});
