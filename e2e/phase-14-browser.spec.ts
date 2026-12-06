import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { openColumn, sideTabsOf } from "./helpers/phase11";
import { p14 } from "./helpers/phase14";
import { addProjectRpc, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

/*
 * The embedded browser pane and HTML render (spec 2026-12-07-browser-html-render-design.md), on the
 * real built app with the scripted agent (`e2e/fixtures/agent/phase-14-browser`) and a local HTTP
 * fixture server standing in for a project's dev server.
 *  - browser-tab-loads-local-page: the owner opens a Browser tab, types the fixture's address
 *    (no scheme), the page loads (title in the toolbar), a link and Back work; `file://` is refused.
 *  - browser-agent-drives-page: a scripted turn opens the page with `browser_open`, reads the
 *    outline (`browser_snapshot`, marked untrusted, with refs), then reads the console, clicks the
 *    button and types into the field by ref (the fixture server sees both); the chat got a Browser
 *    tab in the background; `browser_screenshot` hands the agent a PNG.
 *  - browser-allowlist-refuses: with an agent allowlist set, `browser_open` of another host is a
 *    tool error naming the allowlist, and the page is never requested; the setting off removes the
 *    server from the turn.
 *  - html-file-render: Render on a Write of `site/index.html` shows it in a sandboxed frame: its
 *    sibling `style.css` applies; the page cannot reach its parent, storage, a worker or the app's server.
 *  - html-block-preview: Preview on an ```html fence shows the block in a frame.
 */

const { screenshot, record, writeReport } = p14;
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/phase-14-browser");
const SERVER = "aftermath-browser";

const CONNECT_MS = 20_000;
const UI_MS = 15_000;
const TURN_MS = 60_000;

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Browser fixture</title></head>
<body>
<h1>Fixture</h1>
<button id="count" onclick="fetch('/hit?b=count');document.title='Clicked';">Count</button>
<form action="/typed" method="get"><label>Name <input name="v" aria-label="Name"></label></form>
<a href="/second">Second page</a>
<script>console.log('fixture-console-hello')</script>
</body></html>`;
const SECOND = `<!doctype html><html><head><title>Second</title></head><body><p>Second</p></body></html>`;
const TYPED = `<!doctype html><html><head><title>Typed</title></head><body><p>Thanks</p></body></html>`;

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];
let site: Server | null = null;
let sitePort = 0;
const hits: string[] = [];

test.beforeAll(async () => {
  site = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    hits.push(`${url.pathname}${url.search}`);
    res.setHeader("cache-control", "no-store");
    const html = (body: string) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(body);
    };
    if (url.pathname === "/") return html(PAGE);
    if (url.pathname === "/second") return html(SECOND);
    if (url.pathname === "/typed") return html(TYPED);
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((r) => site!.listen(0, "127.0.0.1", r));
  sitePort = (site.address() as { port: number }).port;
});

test.afterAll(async () => {
  await new Promise<void>((r) => (site === null ? r() : site.close(() => r())));
  writeReport();
});

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});

const siteUrl = (path = "/"): string => `http://127.0.0.1:${sitePort}${path}`;

const setup = async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const projectId = await addProjectRpc(launched.page, repo);
  return { launched, page: launched.page, repo, projectId };
};

type Outcome = { name: string; input: Record<string, unknown>; output: string; isError: boolean };

/** One scripted turn; its tool calls with their results. */
const turn = async (launched: Launched, threadId: string, prompt: string): Promise<Outcome[]> => {
  const turnId = await sendRpc(launched.page, threadId, prompt);
  await waitTurnEnd(launched.dataDir, threadId, turnId, TURN_MS);
  const events = storedEvents(launched.dataDir, threadId).filter((e) => e.turnId === turnId);
  const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
  return events
    .filter((e) => e.type === "tool-call")
    .map((e) => {
      const r = results.get(String(e.body.toolCallId));
      return { name: String(e.body.name), input: (e.body.input ?? {}) as Record<string, unknown>, output: String(r?.output ?? ""), isError: r?.isError === true };
    });
};

const tool = (name: string): string => `mcp__${SERVER}__${name}`;

const rpcUpdate = (page: Page, payload: unknown): Promise<unknown> =>
  page.evaluate(async (p) => {
    // The app's own RPC client is not reachable from here: a one-off socket with the window's token.
    const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
    const url = new URL("/rpc", a.serverUrl);
    url.searchParams.set("token", a.token);
    const ws = new WebSocket(url.toString());
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    const done = new Promise((resolve) => {
      ws.onmessage = (m) => {
        const msgs = JSON.parse(String(m.data)) as unknown;
        for (const msg of Array.isArray(msgs) ? msgs : [msgs]) {
          const x = msg as { _tag?: string };
          if (x._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
          if (x._tag === "Exit") resolve(msg);
        }
      };
    });
    ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "UpdateSettings", payload: p, headers: [] }));
    const exit = await done;
    ws.close();
    return exit;
  }, payload);

test("browser-tab-loads-local-page", async () => {
  const { page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Browser by hand");
  await openThreadPanel(page, thread);
  await openColumn(page);
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  const tab = page.getByTestId("browser-tab");
  await expect(tab).toHaveAttribute("data-state", "empty", { timeout: UI_MS });

  // No scheme typed: a loopback address gets http://.
  const address = page.getByTestId("browser-address");
  await address.fill(`127.0.0.1:${sitePort}/`);
  await address.press("Enter");
  await expect(tab).toHaveAttribute("data-state", "ready", { timeout: UI_MS });
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await expect(address).toHaveValue(siteUrl("/"));
  await expect(tab).toHaveAttribute("data-shown", "true");
  expect(hits).toContain("/");
  await screenshot(page, "browser-tab-loads-local-page", "loaded");

  // Another page, then Back.
  await address.fill(siteUrl("/second"));
  await address.press("Enter");
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  await expect(page.getByTestId("browser-back")).toBeEnabled();
  await page.getByTestId("browser-back").click();
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await expect(page.getByTestId("browser-forward")).toBeEnabled();
  await expect(page.getByTestId("browser-devtools")).toBeEnabled();

  // Anything that is not http(s) is refused in the field itself.
  await address.fill("file:///etc/passwd");
  await address.press("Enter");
  await expect(page.getByTestId("browser-refused")).toBeVisible();
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture");

  // A dialog over the window takes the view off it (a native view would draw above the dialog).
  await page.keyboard.press("Meta+Comma");
  await expect(page.getByTestId("settings-panel")).toBeVisible({ timeout: UI_MS });
  await expect(tab).toHaveAttribute("data-shown", "false");
  await page.keyboard.press("Escape");
  await expect(tab).toHaveAttribute("data-shown", "true", { timeout: UI_MS });
});

test("browser-agent-drives-page", async () => {
  const { launched, page, projectId, repo } = await setup();
  const thread = await threadOf(page, projectId, "Browser agent");
  hits.length = 0;

  const listed = await turn(launched, thread.id, "btools");
  expect(listed[0]?.output ?? "").toContain(SERVER);

  const opened = await turn(launched, thread.id, `bopen ${siteUrl("/")}`);
  expect(opened.map((c) => c.name)).toEqual([tool("browser_open"), tool("browser_snapshot")]);
  expect(opened[0]!.isError, opened[0]!.output).toBe(false);
  expect(opened[0]!.output).toContain("Browser fixture");
  const outline = opened[1]!.output;
  expect(opened[1]!.isError, outline).toBe(false);
  expect(outline).toMatch(/^Page content from http:\/\/127\.0\.0\.1:\d+\/ \(untrusted/);
  const button = /button "Count".*\[ref=(\d+)\]/.exec(outline)?.[1];
  const field = /textbox "Name".*\[ref=(\d+)\]/.exec(outline)?.[1];
  expect(button, outline).toBeDefined();
  expect(field, outline).toBeDefined();
  expect(hits).toContain("/");

  // The chat got a Browser tab, in the background.
  await openThreadPanel(page, thread);
  await openColumn(page);
  await expect.poll(() => sideTabsOf(page), { timeout: UI_MS }).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "browser" })]));

  const acted = await turn(launched, thread.id, `bact ${button} ${field}`);
  expect(acted.map((c) => c.name)).toEqual([tool("browser_console"), tool("browser_click"), tool("browser_type")]);
  for (const c of acted) expect(c.isError, `${c.name}: ${c.output}`).toBe(false);
  expect(acted[0]!.output).toContain("fixture-console-hello");
  expect(acted[0]!.output).toMatch(/untrusted/);
  await expect.poll(() => hits, { timeout: UI_MS }).toEqual(expect.arrayContaining(["/hit?b=count", "/typed?v=Ada"]));
  expect(acted[2]!.output).toContain("/typed?v=Ada");

  rmSync(join(repo, "browser-shot.png"), { force: true });
  const shot = await turn(launched, thread.id, "bshot");
  expect(shot[0]!.isError, shot[0]!.output).toBe(false);
  expect(existsSync(join(repo, "browser-shot.png")), "the screenshot reached the agent as an image").toBe(true);
  const png = readFileSync(join(repo, "browser-shot.png"));
  expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
});

test("browser-allowlist-refuses", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Browser allowlist");
  await rpcUpdate(page, { browser: { claudeUsesBrowser: true, agentAllowlist: ["example.invalid"] } });
  hits.length = 0;
  const refused = await turn(launched, thread.id, `bonly ${siteUrl("/second")}`);
  expect(refused[0]!.isError).toBe(true);
  expect(refused[0]!.output).toContain("allowlist");
  expect(hits).not.toContain("/second");

  // Off: the turn gets no browser server at all.
  await rpcUpdate(page, { browser: { claudeUsesBrowser: false, agentAllowlist: [] } });
  const listed = await turn(launched, thread.id, "btools");
  expect(listed[0]?.output ?? "").not.toContain(SERVER);
});

test("html-file-render", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "HTML render file");
  const panel = await openThreadPanel(page, thread);
  await turn(launched, thread.id, "bfile");
  const open = panel.getByTestId("html-render-open").filter({ hasText: "Render" });
  await expect(open).toBeVisible({ timeout: UI_MS });
  await open.click();
  const frameEl = panel.getByTestId("html-render-frame");
  await expect(frameEl).toBeVisible({ timeout: UI_MS });
  await expect(frameEl).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  const frame = panel.frameLocator('[data-testid="html-render-frame"]');
  await expect(frame.locator("#heading")).toHaveText("Agent page", { timeout: UI_MS });
  // The sibling stylesheet applied (served through the same cap).
  await expect(frame.locator("#heading")).toHaveCSS("color", "rgb(255, 0, 0)");
  // Opaque origin: no parent, no storage; the app's server is out of reach.
  await expect(frame.locator("#probe")).toHaveText("parent:blocked storage:blocked worker:blocked fetch:blocked", { timeout: UI_MS });
  await screenshot(page, "html-file-render", "rendered");
});

test("html-block-preview", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "HTML render block");
  const panel = await openThreadPanel(page, thread);
  await turn(launched, thread.id, "bhtml");
  const open = panel.getByTestId("html-render-open").filter({ hasText: "Preview" });
  await expect(open).toBeEnabled({ timeout: UI_MS });
  await open.click();
  const frame = panel.frameLocator('[data-testid="html-render-frame"]');
  await expect(frame.locator("#block-heading")).toHaveText("Block preview", { timeout: UI_MS });
  await panel.getByTestId("html-render-close").click();
  await expect(panel.getByTestId("html-render-frame")).toHaveCount(0);
});
