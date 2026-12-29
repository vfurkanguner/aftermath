import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { draftPanel, openThreadPanel, threadOf } from "./helpers/phase10";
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
 *  - browser-page-card: the opened page is one card in the reply; a click shows it in its tab.
 *  - browser-open-reveals-panel (card AFT-548): `browser_open` opens the closed column on the
 *    chat's Browser tab, switches to it from a Terminal tab; `show: false` leaves the column
 *    alone; run while the owner is in another chat, only a hint shows: on the owner's toggle
 *    naming the agent's chat, then on the agent's chat's own toggle.
 *  - browser-agent-chooses-select (card 2026-12-16): `browser_select` chooses a native select's
 *    option by label and an <optgroup>'d one by value; the page's input and change listeners fire
 *    (its form error clears) and `browser_snapshot` shows the chosen values.
 *  - browser-allowlist-refuses: with an agent allowlist set, `browser_open` of another host is a
 *    tool error naming the allowlist, and the page is never requested; the setting off removes the
 *    server from the turn.
 *  - browser-three-tabs-own-history: three Browser tabs of one chat (the + launcher and ⌘T in a
 *    browser tab) each load their own page; switching shows each one's own page and history; the
 *    tab strip shows the page titles.
 *  - browser-link-opens-new-tab: a target=_blank link opens the page in a new, active tab; a
 *    ⌘-click opens one in the background; no window ever opens.
 *  - browser-agent-tabs: the agent opens a second tab (newTab), lists, selects and closes tabs;
 *    past the cap (Settings › Browser) a new tab is refused.
 *  - browser-discard-reload-persist: an unused hidden tab is unloaded (no view left) and loads
 *    again when shown; the open tabs come back after a relaunch.
 *  - browser-download-and-copy (card 2026-12-15): a page's download is saved into the Downloads
 *    folder (a taken name gets ` (1)`), never opened; the tab says so and Show in Finder reveals
 *    that file; a page's Copy buttons (`navigator.clipboard.writeText` and `execCommand('copy')`)
 *    reach the system clipboard (the owner's clipboard text is restored after).
 *  - browser-views-end-with-chat: closing a draft chat leaves no browser view behind.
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
<a id="blank" href="/second" target="_blank">Second in a new tab</a>
<script>console.log('fixture-console-hello')</script>
</body></html>`;
const SECOND = `<!doctype html><html><head><title>Second</title></head><body><p>Second</p></body></html>`;
/** The download and Copy fixture (its own page: the agent's tests click the main one's buttons by name). */
const TOOLS = `<!doctype html><html><head><meta charset="utf-8"><title>Browser tools</title></head>
<body>
<a id="dl" href="/download">Download key</a>
<button id="copy" style="position:absolute;left:20px;top:60px;width:160px;height:40px"
  onclick="navigator.clipboard.writeText('token-e2e-modern').then(() => { document.title = 'Copied'; }, (e) => { document.title = 'Copy refused: ' + e.name; })">Copy</button>
<textarea id="legacy-src" readonly>token-e2e-legacy</textarea>
<button id="copy-legacy" style="position:absolute;left:20px;top:120px;width:160px;height:40px"
  onclick="const t = document.getElementById('legacy-src'); t.focus(); t.select(); document.title = document.execCommand('copy') ? 'Legacy copied' : 'Legacy refused';">Copy (legacy)</button>
</body></html>`;
const DOWNLOAD_NAME = "AuthKey_E2E.p8";
/** Plain fixture text (no key material): what the saved file must hold. */
const DOWNLOAD_BODY = "aftermath e2e download fixture\nline two\n";
/**
 * App Store Connect's New App form, in small (card 2026-12-16): two native selects (one with
 * <optgroup>s) whose own listeners record what fired, and a form error that clears only on a
 * change event, as a framework's validation would.
 */
const FORM = `<!doctype html><html><head><meta charset="utf-8"><title>New App</title></head>
<body>
<form>
<label for="lang">Primary Language</label>
<select id="lang" required>
  <option value="">Choose</option>
  <option value="en-US">English (U.S.)</option>
  <option value="en-GB">English (U.K.)</option>
  <option value="tr">Turkish</option>
</select>
<p id="lang-error" role="alert">Primary Language is required.</p>
<label for="bundle">Bundle ID</label>
<select id="bundle">
  <option value="">Choose</option>
  <optgroup label="Explicit">
    <option value="com.example.app">Example App - com.example.app</option>
    <option value="com.example.drama">Drama - com.example.drama</option>
  </optgroup>
  <optgroup label="Wildcard"><option value="com.example.*">Wildcard - com.example.*</option></optgroup>
</select>
</form>
<script>
const seen = [];
for (const id of ["lang", "bundle"]) {
  const el = document.getElementById(id);
  el.addEventListener("input", () => seen.push(id + ":input:" + el.value));
  el.addEventListener("change", () => {
    seen.push(id + ":change:" + el.value);
    if (id === "lang" && el.value !== "") document.getElementById("lang-error").remove();
    fetch("/hit?" + new URLSearchParams({ select: id, value: el.value, events: seen.filter((s) => s.startsWith(id + ":")).join(",") }));
  });
}
</script>
</body></html>`;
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
    if (url.pathname === "/tools") return html(TOOLS);
    if (url.pathname === "/form") return html(FORM);
    if (url.pathname === "/download") {
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", `attachment; filename="${DOWNLOAD_NAME}"`);
      return res.end(DOWNLOAD_BODY);
    }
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

/** Whether the side column is open. */
const columnOpen = async (page: Page): Promise<boolean> => (await page.getByTestId("side-panel").getAttribute("data-open")) === "true";

const closeColumn = async (page: Page): Promise<void> => {
  if (await columnOpen(page)) await page.getByTestId("toggle-side-panel").click();
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(false);
};

/** The kind of the column's selected tab. */
const selectedKind = async (page: Page): Promise<string | null> => (await sideTabsOf(page)).find((t) => t.selected)?.kind ?? null;

test("browser-page-card", async () => {
  // The page a turn opened stays on show as one card in its reply; a click shows it beside the chat.
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Browser card");
  await openThreadPanel(page, thread);
  await turn(launched, thread.id, `bonly ${siteUrl("/")}`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: UI_MS });
  await expect(page.getByTestId("page-card-title")).toHaveText("Browser fixture");
  await expect(page.getByTestId("page-card-under")).toHaveText(new URL(siteUrl("/")).host);
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await closeColumn(page);
  await screenshot(page, "browser-page-card", "opened");
  await card.click();
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("browser");
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await expect(page.locator('[data-testid="browser-tab"]')).toHaveCount(1);

  // Nothing answers on this port: the card says so.
  await turn(launched, thread.id, "bonly http://127.0.0.1:1/");
  await expect(card).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, "browser-page-card", "did-not-open");
  await expect(page.getByTestId("page-card-under").last()).toHaveText(/Nothing is running there|It did not open/);

  // Its server gone, a reload says so.
  const own = createServer((_q, res) => void res.setHeader("content-type", "text/html").end("<title>Up</title>"));
  await new Promise<void>((go) => own.listen(0, "127.0.0.1", go));
  const address = `http://127.0.0.1:${(own.address() as { port: number }).port}/`;
  expect((await turn(launched, thread.id, `bonly ${address}`))[0]!.output).toContain('"Up"');
  own.closeAllConnections();
  await new Promise((go) => own.close(go));
  expect((await turn(launched, thread.id, "breload"))[0]).toMatchObject({ isError: true, output: `${address} did not load: ERR_CONNECTION_REFUSED` });
});

test("browser-open-reveals-panel", async () => {
  // Card AFT-548: on 2026-12-16 browser_open put a sign-in page in a Browser tab the owner could
  // not see (the column closed). Now the column opens on that tab; show: false leaves it alone; in
  // another chat only a hint shows.
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Browser reveal");
  await openThreadPanel(page, thread);
  await closeColumn(page);

  // Closed column: browser_open opens it on the Browser tab with the page.
  const opened = await turn(launched, thread.id, `bonly ${siteUrl("/")}`);
  expect(opened[0]!.isError, opened[0]!.output).toBe(false);
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("browser");
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await screenshot(page, "browser-open-reveals-panel", "closed-opened");

  // Open on another tab (a Terminal): browser_open switches back to Browser.
  await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="terminal"]').click();
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("terminal");
  await turn(launched, thread.id, `bonly ${siteUrl("/second")}`);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("browser");
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  expect(await columnOpen(page)).toBe(true);

  // show: false: the page loads, the panel stays as it is (closed here).
  await closeColumn(page);
  hits.length = 0;
  const quiet = await turn(launched, thread.id, `bquiet ${siteUrl("/")}`);
  expect(quiet[0]!.isError, quiet[0]!.output).toBe(false);
  expect(hits).toContain("/");
  await page.waitForTimeout(2_000);
  expect(await columnOpen(page), "show: false leaves the column closed").toBe(false);
  await expect(page.getByTestId("side-reveal-hint")).toHaveCount(0);

  // The owner is in another chat: the column stays closed and nothing switches; the hint names the
  // agent's chat; going back to the chat shows it on its side-panel toggle, which opens on Browser.
  const other = await threadOf(page, projectId, "Owner typing here");
  await openThreadPanel(page, other);
  await turn(launched, thread.id, `bonly ${siteUrl("/second")}`);
  await page.waitForTimeout(2_000);
  expect(await columnOpen(page), "the owner's chat keeps its column").toBe(false);
  const hint = page.getByTestId("side-reveal-hint");
  // The owner's own toggle names the agent's chat, so they know to look.
  await expect(hint).toHaveText("Agent opened Browser in Browser reveal", { timeout: UI_MS });
  await expect(hint).toHaveAttribute("data-chat", thread.id);
  await expect(hint).toHaveAttribute("data-kind", "browser");
  await openThreadPanel(page, thread);
  await expect(hint).toHaveText("Agent opened Browser", { timeout: UI_MS });
  await screenshot(page, "browser-open-reveals-panel", "hint");
  await hint.click();
  await expect.poll(() => columnOpen(page), { timeout: UI_MS }).toBe(true);
  await expect.poll(() => selectedKind(page), { timeout: UI_MS }).toBe("browser");
  await expect(hint).toHaveCount(0);
});

test("browser-agent-chooses-select", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Browser select");
  hits.length = 0;

  const opened = await turn(launched, thread.id, `bopen ${siteUrl("/form")}`);
  const outline = opened[1]!.output;
  expect(opened[1]!.isError, outline).toBe(false);
  expect(outline).toContain("Primary Language is required.");
  const lang = /combobox "Primary Language".*\[ref=(\d+)\]/.exec(outline)?.[1];
  const bundle = /combobox "Bundle ID".*\[ref=(\d+)\]/.exec(outline)?.[1];
  expect(lang, outline).toBeDefined();
  expect(bundle, outline).toBeDefined();

  // By label (the first select), by value inside an <optgroup> (the second).
  const chose = await turn(launched, thread.id, `bchoose ${lang} ${bundle}`);
  expect(chose.map((c) => c.name)).toEqual([tool("browser_select"), tool("browser_select"), tool("browser_snapshot")]);
  for (const c of chose) expect(c.isError, `${c.name}: ${c.output}`).toBe(false);
  expect(chose[0]!.output).toContain('Chose "English (U.K.)" (value "en-GB")');
  expect(chose[1]!.output).toContain('Chose "Drama - com.example.drama" (value "com.example.drama")');
  // The page's own listeners saw a user's choice: input, then change.
  await expect
    .poll(() => hits, { timeout: UI_MS })
    .toEqual(
      expect.arrayContaining([
        `/hit?${new URLSearchParams({ select: "lang", value: "en-GB", events: "lang:input:en-GB,lang:change:en-GB" })}`,
        `/hit?${new URLSearchParams({ select: "bundle", value: "com.example.drama", events: "bundle:input:com.example.drama,bundle:change:com.example.drama" })}`,
      ]),
    );
  // The snapshot shows the chosen values, and the form's error has cleared.
  const after = chose[2]!.output;
  expect(after).toMatch(/combobox "Primary Language".*value="English \(U\.K\.\)"/);
  expect(after).toMatch(/combobox "Bundle ID".*value="Drama - com\.example\.drama"/);
  expect(after).not.toContain("Primary Language is required.");

  // An option the select does not have: refused, with the select's options listed.
  const missing = await turn(launched, thread.id, `bchoose-missing ${lang}`);
  expect(missing[0]!.isError).toBe(true);
  expect(missing[0]!.output).toContain('has no option labelled or valued "Klingon"');
  expect(missing[0]!.output).toContain('"Turkish" (value "tr")');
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

// ---------------------------------------------------------------- several tabs per chat

/** The browser views alive in the main now (each tab's own; sessions are `persist:browser-*`). */
const liveViews = (launched: Launched): Promise<number> =>
  launched.app.evaluate(
    ({ webContents }) =>
      webContents.getAllWebContents().filter((w) => !w.isDestroyed() && /Partitions[\\/]browser-/.test(w.session.storagePath ?? "")).length,
  );

/** The Browser tabs of the strip, in order: id, title, selected. */
const browserTabs = (page: Page) =>
  page.locator('[data-testid="side-tab"][data-kind="browser"]').evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute("data-tab-id") ?? "",
      title: el.querySelector('[data-testid="side-tab-title"]')?.textContent ?? "",
      selected: el.getAttribute("aria-selected") === "true",
    })),
  );

const selectTab = (page: Page, id: string) => page.locator(`[data-testid="side-tab"][data-tab-id="${id}"]`).click();

/** Types `url` in the shown Browser tab's address field and waits for `title`. */
const go = async (page: Page, url: string, title: string): Promise<void> => {
  const address = page.getByTestId("browser-address");
  await address.fill(url);
  await address.press("Enter");
  await expect(page.getByTestId("browser-title")).toHaveText(title, { timeout: UI_MS });
};

/** A thread with its panel and the column open, and a first Browser tab on the fixture page. */
const threadWithBrowser = async (title: string) => {
  const s = await setup();
  const thread = await threadOf(s.page, s.projectId, title);
  await openThreadPanel(s.page, thread);
  await openColumn(s.page);
  await s.page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await go(s.page, siteUrl("/"), "Browser fixture");
  return { ...s, thread };
};

test("browser-three-tabs-own-history", async () => {
  const { page, launched } = await threadWithBrowser("Three tabs");
  // Tab 1 gets a history of its own.
  await go(page, siteUrl("/second"), "Second");
  await expect(page.getByTestId("browser-back")).toBeEnabled();

  // ⌘T in a browser tab opens another browser tab, focus in its address field.
  await page.getByTestId("browser-address").focus();
  await page.keyboard.press("Meta+KeyT");
  await expect.poll(async () => (await browserTabs(page)).length, { timeout: UI_MS }).toBe(2);
  await expect(page.getByTestId("browser-tab")).toHaveAttribute("data-state", "empty");
  await expect(page.getByTestId("browser-address")).toBeFocused();
  await go(page, siteUrl("/typed"), "Typed");
  await expect(page.getByTestId("browser-back")).toBeDisabled();

  // The + launcher's Browser card makes a third.
  await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await go(page, siteUrl("/"), "Browser fixture");

  const tabs = await browserTabs(page);
  expect(tabs.map((t) => t.title)).toEqual(["Second", "Typed", "Browser fixture"]);
  expect(await liveViews(launched)).toBe(3);
  await screenshot(page, "browser-three-tabs-own-history", "three-tabs");

  // Each tab shows its own page and its own history.
  await selectTab(page, tabs[0]!.id);
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  await expect(page.getByTestId("browser-back")).toBeEnabled();
  await page.getByTestId("browser-back").click();
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await selectTab(page, tabs[1]!.id);
  await expect(page.getByTestId("browser-title")).toHaveText("Typed", { timeout: UI_MS });
  await expect(page.getByTestId("browser-back")).toBeDisabled();
  await expect(page.getByTestId("browser-tab")).toHaveAttribute("data-shown", "true");

  // Closing one ends its view only.
  await page.locator(`[data-testid="side-tab-close"][data-tab-id="${tabs[1]!.id}"]`).click();
  await expect.poll(() => liveViews(launched), { timeout: UI_MS }).toBe(2);
});

test("browser-link-opens-new-tab", async () => {
  const { page, launched } = await threadWithBrowser("Links");
  const before = (await browserTabs(page))[0]!;
  const click = (how: "blank" | "meta") =>
    launched.app.evaluate(
      async ({ webContents }, { prefix, how }) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL() === prefix);
        if (wc === undefined) throw new Error("no fixture page");
        if (how === "blank") {
          await wc.executeJavaScript("document.getElementById('blank').click()", true);
          return;
        }
        const r = (await wc.executeJavaScript(
          "(() => { const b = document.getElementById('blank').getBoundingClientRect(); return { x: b.x + 4, y: b.y + b.height / 2 }; })()",
        )) as { x: number; y: number };
        const at = { x: Math.round(r.x), y: Math.round(r.y) };
        wc.sendInputEvent({ type: "mouseDown", ...at, button: "left", clickCount: 1, modifiers: ["meta"] });
        wc.sendInputEvent({ type: "mouseUp", ...at, button: "left", clickCount: 1, modifiers: ["meta"] });
      },
      { prefix: siteUrl("/"), how },
    );

  // target=_blank: a new tab, next to its opener, shown.
  await click("blank");
  await expect.poll(async () => (await browserTabs(page)).length, { timeout: UI_MS }).toBe(2);
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  const afterBlank = await browserTabs(page);
  expect(afterBlank[0]!.id).toBe(before.id);
  expect(afterBlank[1]!.selected).toBe(true);
  // No window: the app's own window and nothing else.
  expect(await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

  // ⌘-click from the first tab: a third tab, in the background.
  await selectTab(page, before.id);
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await click("meta");
  await expect.poll(async () => (await browserTabs(page)).length, { timeout: UI_MS }).toBe(3);
  expect((await browserTabs(page)).find((t) => t.selected)?.id).toBe(before.id);
  await screenshot(page, "browser-link-opens-new-tab", "opened");
});

test("browser-agent-tabs", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "Agent tabs");

  const first = await turn(launched, thread.id, `bopen ${siteUrl("/")}`);
  expect(first[0]!.isError, first[0]!.output).toBe(false);
  const firstId = /In browser tab (st-[\w-]+)/.exec(first[0]!.output)?.[1];
  expect(firstId, first[0]!.output).toBeDefined();

  const second = await turn(launched, thread.id, `btab ${siteUrl("/second")}`);
  expect(second[0]!.isError, second[0]!.output).toBe(false);
  const secondId = /In browser tab (st-[\w-]+)/.exec(second[0]!.output)?.[1];
  expect(secondId).toBeDefined();
  expect(secondId).not.toBe(firstId);

  const listed = await turn(launched, thread.id, "blist");
  const list = listed[0]!.output;
  expect(list).toMatch(/untrusted/);
  expect(list).toContain(`${firstId}:`);
  expect(list).toContain(`${secondId} (selected)`);
  expect(list).toContain('"Second"');

  // A tab off the allowlist is listed without its address or title.
  await rpcUpdate(page, { browser: { claudeUsesBrowser: true, agentAllowlist: ["example.invalid"] } });
  const hidden = (await turn(launched, thread.id, "blist"))[0]!.output;
  expect(hidden).toContain("outside the owner's browser allowlist");
  expect(hidden).not.toContain(siteUrl("/second"));
  await rpcUpdate(page, { browser: { claudeUsesBrowser: true, agentAllowlist: [] } });

  // Selecting the first: the next tool reads its page.
  const selected = await turn(launched, thread.id, `bselect ${firstId}`);
  expect(selected[0]!.isError, selected[0]!.output).toBe(false);
  expect(selected[1]!.output).toContain("Browser fixture");

  // Both tabs are in the chat's strip, in the background.
  await openThreadPanel(page, thread);
  await openColumn(page);
  await expect.poll(async () => (await browserTabs(page)).map((t) => t.id), { timeout: UI_MS }).toEqual([firstId, secondId]);

  const closed = await turn(launched, thread.id, `bclose ${secondId}`);
  expect(closed[0]!.isError, closed[0]!.output).toBe(false);
  await expect.poll(async () => (await browserTabs(page)).map((t) => t.id), { timeout: UI_MS }).toEqual([firstId]);
  const unknown = await turn(launched, thread.id, `bclose ${secondId}`);
  expect(unknown[0]!.isError).toBe(true);

  // The cap: at 2 tabs, a third is refused.
  await rpcUpdate(page, { browser: { claudeUsesBrowser: true, agentAllowlist: [], tabCap: 2 } });
  expect((await turn(launched, thread.id, `btab ${siteUrl("/typed")}`))[0]!.isError).toBe(false);
  const refused = await turn(launched, thread.id, `btab ${siteUrl("/typed")}`);
  expect(refused[0]!.isError).toBe(true);
  expect(refused[0]!.output).toContain("the most it may hold");
  await expect.poll(async () => (await browserTabs(page)).length, { timeout: UI_MS }).toBe(2);
  // The owner's launcher says so too.
  await page.getByTestId("side-new-tab").click();
  await expect(page.locator('[data-testid="side-kind-card"][data-kind="browser"]')).toHaveAttribute("aria-disabled", "true");
});

test("browser-discard-reload-persist", async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const env = { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_BROWSER_DISCARD_MS: "1500" };
  const launched = await launchApp(env, { dataDir });
  apps.push(launched);
  const page = launched.page;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const projectId = await addProjectRpc(page, repo);
  const thread = await threadOf(page, projectId, "Discard");
  await openThreadPanel(page, thread);
  await openColumn(page);
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await go(page, siteUrl("/"), "Browser fixture");
  await go(page, siteUrl("/second"), "Second");
  await page.getByTestId("browser-address").focus();
  await page.keyboard.press("Meta+KeyT");
  await go(page, siteUrl("/typed"), "Typed");
  const [a, b] = await browserTabs(page);

  // The hidden tab is unloaded once unused long enough; the shown one stays.
  await expect.poll(() => liveViews(launched), { timeout: UI_MS }).toBe(1);
  hits.length = 0;
  await selectTab(page, a!.id);
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  expect(hits).toContain("/second");
  // Its history came back with it.
  await expect(page.getByTestId("browser-back")).toBeEnabled();
  await screenshot(page, "browser-discard-reload-persist", "reloaded");

  // A relaunch brings both tabs back (selected: the one shown last), each loading when shown.
  await page.waitForTimeout(800);
  await launched.app.close();
  const again = await launchApp(env, { dataDir });
  apps.push(again);
  await expect(again.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  await openThreadPanel(again.page, thread);
  await openColumn(again.page);
  await expect.poll(async () => (await browserTabs(again.page)).map((t) => [t.id, t.title]), { timeout: UI_MS }).toEqual([
    [a!.id, "Second"],
    [b!.id, "Typed"],
  ]);
  hits.length = 0;
  await selectTab(again.page, b!.id);
  await expect(again.page.getByTestId("browser-tab")).toHaveAttribute("data-shown", "true", { timeout: UI_MS });
  await expect(again.page.getByTestId("browser-title")).toHaveText("Typed", { timeout: UI_MS });
  // Shown, it loaded its page again (the title alone could be the saved one).
  await expect.poll(() => hits, { timeout: UI_MS }).toContain("/typed");
});

test("browser-download-and-copy", async () => {
  const { page, launched } = await threadWithBrowser("Download and copy");
  await go(page, siteUrl("/tools"), "Browser tools");
  // Downloads land in a scratch folder, never the owner's ~/Downloads.
  const downloads = join(makeTempRoot().root, "Downloads");
  roots.push(dirname(downloads));
  mkdirSync(downloads, { recursive: true });
  await launched.app.evaluate(({ app }, dir) => app.setPath("downloads", dir), downloads);
  // Show in Finder is recorded (the E2E guards make it a no-op): which file it was asked for.
  await launched.app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __revealed: string[] };
    g.__revealed = [];
    shell.showItemInFolder = (path: string) => void g.__revealed.push(path);
  });
  const inPage = (script: string) =>
    launched.app.evaluate(
      async ({ webContents }, { url, script }) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
        if (wc === undefined) throw new Error("no tools page");
        return wc.executeJavaScript(script, true);
      },
      { url: siteUrl("/tools"), script },
    );

  // A download is saved, not cancelled, and the tab says where it went.
  await inPage("document.getElementById('dl').click()");
  const notice = page.getByTestId("browser-download");
  await expect(notice).toHaveAttribute("data-state", "completed", { timeout: UI_MS });
  await expect(notice).toContainText(`Downloaded ${DOWNLOAD_NAME} to Downloads`);
  const saved = join(downloads, DOWNLOAD_NAME);
  await expect.poll(() => existsSync(saved), { timeout: UI_MS }).toBe(true);
  expect(readFileSync(saved, "utf8")).toBe(DOWNLOAD_BODY);
  await screenshot(page, "browser-download-and-copy", "downloaded");

  // Show in Finder reveals that file; nothing was opened.
  await page.getByTestId("browser-download-reveal").click();
  await expect.poll(() => launched.app.evaluate(() => (globalThis as unknown as { __revealed: string[] }).__revealed), { timeout: UI_MS }).toEqual([saved]);
  const blocked = await launched.app.evaluate(() => ((globalThis as unknown as { __aftermathBlocked?: { api: string }[] }).__aftermathBlocked ?? []).map((b) => b.api));
  expect(blocked).not.toContain("shell.openPath");
  expect(blocked).not.toContain("shell.openExternal");

  // The same file again never overwrites the first: it takes the next free name.
  await inPage("document.getElementById('dl').click()");
  await expect(notice).toContainText(`Downloaded AuthKey_E2E (1).p8 to Downloads`, { timeout: UI_MS });
  expect(existsSync(join(downloads, "AuthKey_E2E (1).p8"))).toBe(true);
  expect(readFileSync(saved, "utf8")).toBe(DOWNLOAD_BODY);
  await page.getByTestId("browser-download-dismiss").click();
  await expect(notice).toHaveCount(0);

  // Copy buttons reach the system clipboard (the owner's clipboard text is restored after).
  const before = await launched.app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await launched.app.evaluate(({ clipboard }) => clipboard.clear());
    await launched.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((w) => w.getURL() === url)?.focus(), siteUrl("/tools"));
    await inPage("document.getElementById('copy').click()");
    await expect(page.getByTestId("browser-title")).toHaveText("Copied", { timeout: UI_MS });
    await expect.poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: UI_MS }).toBe("token-e2e-modern");

    await inPage("document.getElementById('copy-legacy').click()");
    await expect(page.getByTestId("browser-title")).toHaveText("Legacy copied", { timeout: UI_MS });
    await expect.poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: UI_MS }).toBe("token-e2e-legacy");

    // Reading the clipboard stays denied.
    const read = await inPage("navigator.clipboard.readText().then(() => 'read', (e) => 'refused: ' + e.name)");
    expect(read).toMatch(/^refused/);
  } finally {
    await launched.app.evaluate(({ clipboard }, text) => clipboard.writeText(text), before);
  }
});

test("browser-own-keys", async () => {
  const { page, launched } = await threadWithBrowser("Browser keys");
  const address = page.getByTestId("browser-address");
  await go(page, siteUrl("/second"), "Second");
  // In the toolbar: ⌘[ goes back, ⌘R loads the page again, ⌘L is the address.
  await address.focus();
  await page.keyboard.press("Meta+BracketLeft");
  await expect(page.getByTestId("browser-title")).toHaveText("Browser fixture", { timeout: UI_MS });
  await page.keyboard.press("Meta+BracketRight");
  await expect(page.getByTestId("browser-title")).toHaveText("Second", { timeout: UI_MS });
  hits.length = 0;
  await page.getByTestId("browser-reload").focus();
  await page.keyboard.press("Meta+KeyR");
  await expect.poll(() => hits, { timeout: UI_MS }).toContain("/second");
  await page.keyboard.press("Meta+KeyL");
  await expect(address).toBeFocused();
  // In the page itself the desktop shell reads them.
  await page.getByTestId("browser-reload").focus();
  const inPage = (keyCode: string) =>
    launched.app.evaluate(
      ({ webContents }, { url, keyCode, mod }) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
        if (wc === undefined) throw new Error("no fixture page");
        wc.focus();
        wc.sendInputEvent({ type: "keyDown", keyCode, modifiers: [mod] });
      },
      { url: siteUrl("/second"), keyCode, mod: process.platform === "darwin" ? ("meta" as const) : ("control" as const) },
    );
  hits.length = 0;
  await inPage("R");
  await expect.poll(() => hits, { timeout: UI_MS }).toContain("/second");
  await inPage("L");
  await expect(address).toBeFocused({ timeout: UI_MS });
});

test("browser-views-end-with-chat", async () => {
  const { launched, page } = await setup();
  // The draft takes the project once the sidebar has it.
  await expect(page.getByTestId("sidebar-board")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Meta+KeyT");
  const draft = draftPanel(page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await openColumn(page);
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await go(page, siteUrl("/"), "Browser fixture");
  await page.getByTestId("browser-address").focus();
  await page.keyboard.press("Meta+KeyT");
  await go(page, siteUrl("/second"), "Second");
  expect(await liveViews(launched)).toBe(2);

  // The draft closes unsent: its tabs, and their views, end with it.
  await draft.getByTestId("composer-input").click();
  await page.keyboard.press("Meta+KeyW");
  await expect(draftPanel(page)).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(() => liveViews(launched), { timeout: UI_MS }).toBe(0);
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
