import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { artifactCsp, contentTypeOf, frameCsp, frameHandler, parseFramePath } from "./frame-route.js";
import { PICKER } from "./design-picker.js";
import { makeRenderStore } from "./html-renders.js";

const HOST = "127.0.0.1:4321";

let root: string;
let outside: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "frame-root-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "frame-outside-")));
  mkdirSync(join(root, "site", "img"), { recursive: true });
  writeFileSync(join(root, "site", "index.html"), "<link rel=stylesheet href=style.css><h1>hi</h1>");
  writeFileSync(join(root, "site", "style.css"), "h1{color:red}");
  writeFileSync(join(root, "site", "img", "a.png"), "png");
  writeFileSync(join(root, "secret.txt"), "above the dir");
  writeFileSync(join(outside, "x.txt"), "outside");
  symlinkSync(join(outside, "x.txt"), join(root, "site", "link.txt"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const serve = async (store: ReturnType<typeof makeRenderStore>, url: string, host = HOST) => {
  const handler = frameHandler({ lookup: store.lookup } as never);
  const request = HttpServerRequest.fromWeb(new Request(`http://${HOST}${url}`, { headers: { host } }));
  // The body is read inside the request's scope, as the server writes it before the scope closes.
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const response = yield* handler(request);
        const web = HttpServerResponse.toWeb(response);
        const body = yield* Effect.promise(() => web.text());
        return { status: web.status, csp: web.headers.get("content-security-policy") ?? "", type: web.headers.get("content-type"), body };
      }),
    ),
  );
};

const fileStore = () => {
  const store = makeRenderStore();
  const cap = store.put({ kind: "file", dir: join(root, "site"), entry: "index.html", confinement: { roots: [root], excluded: [] }, projectId: "p" });
  return { store, cap };
};

describe("parseFramePath", () => {
  const cap = "a".repeat(43);
  test("cap and decoded segments", () => {
    expect(parseFramePath(`/frame/${cap}/img/a%20b.png?x=1`)).toEqual({ cap, segments: ["img", "a b.png"] });
  });
  test("refuses traversal, empty and encoded separators", () => {
    for (const bad of [`/frame/${cap}/../x`, `/frame/${cap}/%2e%2e/x`, `/frame/${cap}/a%2Fb`, `/frame/${cap}//x`, `/frame/${cap}`, `/frame/short/x`, `/files/${cap}/x`]) {
      expect(parseFramePath(bad)).toBeNull();
    }
  });
});

test("types and CSP", () => {
  expect(contentTypeOf("a.HTML")).toMatch(/^text\/html/);
  expect(contentTypeOf("a.unknown")).toBe("application/octet-stream");
  const csp = frameCsp("http://127.0.0.1:1/frame/c/");
  expect(csp).toMatch(/^sandbox allow-scripts allow-forms;/);
  expect(csp).not.toMatch(/allow-same-origin|allow-popups|allow-top-navigation/);
  expect(csp).toContain("connect-src https:");
  expect(csp).not.toMatch(/connect-src[^;]*http:/);
});

describe("file renders", () => {
  test("serves the file and its siblings with the sandbox CSP", async () => {
    const { store, cap } = fileStore();
    const page = await serve(store, `/frame/${cap}/index.html`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("<h1>hi</h1>");
    expect(page.csp).toContain("sandbox allow-scripts");
    expect(page.csp).toContain(`http://${HOST}/frame/${cap}/`);
    const css = await serve(store, `/frame/${cap}/style.css`);
    expect(css.status).toBe(200);
    expect(css.type).toMatch(/^text\/css/);
    expect((await serve(store, `/frame/${cap}/img/a.png`)).status).toBe(200);
  });
  test("never above the directory, never through a symlink, never a missing cap", async () => {
    const { store, cap } = fileStore();
    expect((await serve(store, `/frame/${cap}/../secret.txt`)).status).toBe(404);
    expect((await serve(store, `/frame/${cap}/%2e%2e/secret.txt`)).status).toBe(404);
    expect((await serve(store, `/frame/${cap}/link.txt`)).status).toBe(404);
    expect((await serve(store, `/frame/${cap}/nope.html`)).status).toBe(404);
    expect((await serve(store, `/frame/${"b".repeat(43)}/index.html`)).status).toBe(404);
  });
  test("a non-loopback Host is refused (DNS rebinding)", async () => {
    const { store, cap } = fileStore();
    expect((await serve(store, `/frame/${cap}/index.html`, "evil.example:4321")).status).toBe(404);
  });
});

test("block renders serve index.html only", async () => {
  const store = makeRenderStore();
  const cap = store.put({ kind: "block", html: Buffer.from("<p>block</p>"), projectId: "p" });
  const page = await serve(store, `/frame/${cap}/index.html`);
  expect(page.status).toBe(200);
  expect(page.body).toBe("<p>block</p>");
  expect((await serve(store, `/frame/${cap}/style.css`)).status).toBe(404);
});

test("a screen from another Mac is served as this Mac's designs are: closed, with the picker", async () => {
  const store = makeRenderStore();
  const cap = store.put({ kind: "block", html: Buffer.from("<p>screen</p>"), projectId: "h", screen: true });
  const page = await serve(store, `/frame/${cap}/index.html`);
  expect(page.csp).toBe(artifactCsp(`http://${HOST}/frame/${cap}/`));
  expect(page.csp).not.toContain("https:");
  expect(page.body.startsWith("<p>screen</p>")).toBe(true);
  expect(page.body).toContain("<script>");
  store.drop(cap);
  expect((await serve(store, `/frame/${cap}/index.html`)).status).toBe(404);
});

test("MCP App views serve view.html only, under the view's own CSP", async () => {
  const store = makeRenderStore();
  const cap = store.put({ kind: "mcp-app", html: Buffer.from("<p>app</p>"), csp: { connectDomains: ["https://api.x.test"] }, projectId: "p" });
  const page = await serve(store, `/frame/${cap}/view.html`);
  expect(page.status).toBe(200);
  expect(page.body).toBe("<p>app</p>");
  expect(page.csp).toMatch(/^sandbox allow-scripts allow-forms;/);
  expect(page.csp).toContain("connect-src https://api.x.test");
  expect(page.csp).toContain("frame-src 'none'");
  expect(page.csp).not.toContain("https:;");
  expect((await serve(store, `/frame/${cap}/index.html`)).status).toBe(404);
});

test("the store keeps at most its limit, least recently used dropped", () => {
  const store = makeRenderStore(2);
  const a = store.put({ kind: "block", html: Buffer.from("a"), projectId: "p" });
  const b = store.put({ kind: "block", html: Buffer.from("b"), projectId: "p" });
  store.lookup(a);
  store.put({ kind: "block", html: Buffer.from("c"), projectId: "p" });
  expect(store.lookup(a)._tag).toBe("Some");
  expect(store.lookup(b)._tag).toBe("None");
});

test("an artifact's files are served with no way to the network", async () => {
  const store = makeRenderStore();
  const dir = join(root, "site");
  const cap = store.put({ kind: "file", dir, entry: "index.html", confinement: { roots: [dir], excluded: [] }, projectId: "p", closed: true });
  const page = await serve(store, `/frame/${cap}/index.html`);
  expect(page.status).toBe(200);
  expect(page.csp).toBe(artifactCsp(`http://${HOST}/frame/${cap}/`));
  expect(page.csp).toMatch(/^sandbox allow-scripts allow-forms;/);
  expect(page.csp).not.toContain("https:");
  expect(page.csp).toContain("frame-src 'none'");
  expect((await serve(store, `/frame/${cap}/style.css`)).status).toBe(200);
});

test("a design's pages carry the picker, with their length and the closed CSP; its other files do not", async () => {
  const store = makeRenderStore();
  const dir = join(root, "site");
  const entry = { kind: "file", dir, entry: "index.html", confinement: { roots: [dir], excluded: [] }, projectId: "p", closed: true } as const;
  const page = await serve(store, `/frame/${store.put({ ...entry, pick: true })}/index.html`);
  const plain = await serve(store, `/frame/${store.put(entry)}/index.html`);
  expect(page.body).toBe(plain.body + Buffer.from(PICKER).toString("utf8"));
  expect(page.csp).not.toContain("https:");
  expect((await serve(store, `/frame/${store.put({ ...entry, pick: true })}/style.css`)).body).not.toContain("aftermath");
});
