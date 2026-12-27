// A shared artifact's link, opened in the capture browser: the auth Worker's own routes answer both
// hosts (its test harness, with R2 in memory), so the sign-in by email, the cookies, the CSP and the
// sandbox are the browser's real ones.
//
// How this can fail (written before the test):
// - the sign-in cannot come back to the share's host (cookie, CSP `form-action`, redirect rule);
// - the sandboxed frame does not get its own files (a stylesheet, a fetch), or gets more than them:
//   the network, this host's cookies, the page around it;
// - the owner's note on a design is read as a page and not as words;
// - a design's screens are not where they belong.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, expect, test } from "@playwright/test";
import type { Bucket } from "../infra/auth-worker/src/env";
import { ISSUER, setup } from "../infra/auth-worker/test/harness";
import { captureBrowserExecutable } from "./helpers/auth-browser";
import { stickyPage } from "../packages/server/src/artifacts/stickies";
import { createReporter } from "./helpers/report";

const SHARE = "https://share.example.test";
const { screenshot, record, writeReport } = createReporter("share-pages");

let browser: Browser | null = null;
let server: Server | null = null;
let tmp: string | null = null;
test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
  await browser?.close().catch(() => undefined);
  server?.closeAllConnections();
  server?.close();
  if (tmp !== null) rmSync(tmp, { recursive: true, force: true });
  browser = server = tmp = null;
});
test.afterAll(() => writeReport());

const PAGE = `<!doctype html><link rel="stylesheet" href="css/page.css"><h1>Slow tests</h1><p id="own"></p><p id="net"></p><p id="cookie"></p><p id="top"></p>
<script>
const say = (id, t) => (document.getElementById(id).textContent = t);
fetch("data.json").then((r) => r.json()).then((d) => say("own", d.v), () => say("own", "failed"));
fetch("https://auth.example.test/jwks").then(() => say("net", "reached"), () => say("net", "blocked"));
try { say("cookie", document.cookie === "" ? "none" : "read"); } catch { say("cookie", "blocked"); }
try { say("top", parent.document.title); } catch { say("top", "blocked"); }
</script>`;
const NOTE = { id: "n1", page: "page-1", x: 0, y: -260, width: 390, height: 180, font: 28, color: "yellow", text: "Ask Deniz <b>first</b>\nThen ship" } as const;
const screen = (name: string, color: string) => `<body style="margin:0;background:${color};font:32px sans-serif"><h1>${name}</h1>`;

test("share-link-signs-in-and-shows-the-artifact", async () => {
  test.setTimeout(90_000);
  const t = "share-link-signs-in-and-shows-the-artifact";
  const objects = new Map<string, Uint8Array>();
  const r2: Bucket = {
    put: async (key, value) => void objects.set(key, value.slice()),
    get: async (key, { range }) => ({ body: new Response(objects.get(key)!.slice(range.offset, range.offset + range.length)).body! }),
    delete: async (key) => void objects.delete(key),
  };
  const w = await setup({ SHARES: r2, SHARE_URL: SHARE, AUTH_URL: ISSUER });
  // The browser keeps its cookies by the real clock.
  w.advance(Math.floor(Date.now() / 1000) - w.nowS());
  const { access_token } = await w.tokensFor();
  const share = async (manifest: Record<string, unknown>, files: Record<string, string>): Promise<string> => {
    const line = JSON.stringify({ ...manifest, files: Object.entries(files).map(([path, text]) => ({ path, size: Buffer.byteLength(text) })) });
    const r = await w.call("/shares", { method: "POST", headers: { authorization: `Bearer ${access_token}` }, body: `${line}\n${Object.values(files).join("")}` });
    return ((await r.json()) as { url: string }).url;
  };
  const pageUrl = await share({ kind: "page", title: "Slow tests" }, { "index.html": PAGE, "css/page.css": "h1{color:rgb(1, 2, 3)}", "data.json": '{"v":"own file"}' });
  const at = { y: 0, width: 390, height: 844 };
  const designUrl = await share(
    { kind: "design", title: "Checkout", screens: [{ ...at, file: "a.html", name: "Cart", x: 0 }, { ...at, file: "b.html", name: "Payment", x: 470 }, { file: "notes/n1.html", name: "Note", x: 0, y: -260, width: 390, height: 180 }] },
    { "a.html": screen("Cart", "#fff"), "b.html": screen("Payment", "#eef"), "notes/n1.html": stickyPage(NOTE) },
  );

  // Both hosts are one local TLS server: redirects between them are then the browser's own.
  tmp = mkdtempSync(join(tmpdir(), "share-pages-"));
  const [key, cert] = [join(tmp, "key.pem"), join(tmp, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=share.example.test", "-keyout", key, "-out", cert], { stdio: "ignore" });
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const origin = `https://${req.headers.host}`;
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    const r = await w.call(origin === ISSUER ? req.url! : `${origin}${req.url}`, { method: req.method!, headers, ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }) });
    res.writeHead(r.status, { ...Object.fromEntries(r.headers), "set-cookie": r.headers.getSetCookie() });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  browser = await chromium.launch({ headless: true, executablePath: captureBrowserExecutable(), args: ["--no-proxy-server", `--host-resolver-rules=MAP * 127.0.0.1:${port}`] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(pageUrl);
  await expect(page.getByText("Someone shared an artifact with you")).toBeVisible();
  await page.getByRole("link", { name: "Email me a link" }).click();
  await page.locator('input[name="email"]').fill("bo@example.com");
  await page.locator('button[type="submit"]').first().click();
  await expect.poll(() => w.mail.length).toBe(1);
  await page.goto(/https:\/\/auth\.example\.test\/email\/verify\?token=[\w-]+/.exec(w.mail[0]!.text)![0]);
  await page.getByRole("button", { name: "Continue to Aftermath" }).click();

  await expect(page).toHaveURL(pageUrl);
  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#own")).toHaveText("own file");
  await expect(frame.locator("h1")).toHaveCSS("color", "rgb(1, 2, 3)");
  await expect(frame.locator("#net")).toHaveText("blocked");
  await expect(frame.locator("#cookie")).toHaveText("blocked");
  await expect(frame.locator("#top")).toHaveText("blocked");
  await screenshot(page, t, "page");

  // Signed in already: the next link opens at once.
  await page.goto(designUrl);
  const note = page.frameLocator('iframe[title="Note"]').locator("body");
  await expect(note).toHaveText("Ask Deniz <b>first</b>\nThen ship");
  await expect(note).toHaveCSS("background-color", "rgb(243, 220, 140)");
  await expect(page.frameLocator('iframe[title="Payment"]').locator("h1")).toHaveText("Payment");
  const [cart, payment] = await Promise.all(["Cart", "Payment"].map((name) => page.locator(`iframe[title="${name}"]`).boundingBox()));
  expect(payment!.x - cart!.x).toBe(470);
  await screenshot(page, t, "design");
});
