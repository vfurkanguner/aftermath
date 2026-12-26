import { describe, expect, it } from "vite-plus/test";
import type { Bucket } from "../src/env.js";
import { FLOW_COOKIE } from "../src/providers.js";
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
