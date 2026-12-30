import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import type { BrowserOp, SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";
import { PRINT_A4 } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { WebSocketServer } from "ws";
import { makePagePrinter } from "../artifacts/printer.js";
import { browserPortOf, noopShellPort } from "../notify/shell-port.js";
import type { CdpEvent, Chromium } from "./chromium.js";
import { withHeadlessShell } from "./port.js";
import { type HeadlessShell, type HeadlessShellOptions, makeHeadlessShell } from "./shell.js";
import { testBrowser } from "./test-browser.js";

type Result = Extract<SHELL_TO_SERVER, { type: "browser-result" }>;
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const listen = async (handler: Handler): Promise<{ server: Server; port: number }> => {
  const server = createServer(handler);
  await new Promise<void>((go) => server.listen(0, "127.0.0.1", go));
  return { server, port: (server.address() as AddressInfo).port };
};
const local = (port: number) => new Promise<ReturnType<typeof connect>>((go, no) => {
  const s = connect(port, "127.0.0.1", () => go(s));
  s.once("error", no);
});

interface Rig {
  readonly shell: HeadlessShell;
  readonly op: (op: BrowserOp, args?: Record<string, string>, over?: { chat?: string; allowlist?: string[]; tabCap?: number }) => Promise<Result>;
  readonly ask: (message: SERVER_TO_SHELL & { id: string }) => Promise<SHELL_TO_SERVER>;
}
const rigs: HeadlessShell[] = [];
const rig = (opts: Partial<HeadlessShellOptions> & { browserPath: string; serverPort: number }): Rig => {
  const waiting = new Map<string, (m: SHELL_TO_SERVER) => void>();
  const shell = makeHeadlessShell({
    ownPorts: () => new Set(),
    connectLocal: local,
    log: () => undefined,
    answer: (m) => "id" in m && waiting.get(m.id)?.(m),
    ...opts,
  });
  rigs.push(shell);
  let seq = 0;
  const ask: Rig["ask"] = (message) =>
    new Promise((resolve) => {
      waiting.set(message.id, resolve);
      expect(shell.post(message)).toBe(true);
    });
  return {
    shell,
    ask,
    op: (op, args = {}, over = {}) =>
      ask({ type: "browser-command", id: `op-${++seq}`, chatKey: over.chat ?? "chat-1", projectId: "p", op, args, allowlist: over.allowlist ?? [], tabCap: over.tabCap ?? 8 }) as Promise<Result>,
  };
};

const browserPath = await testBrowser();

// ------------------------------------------------------------ a real Chromium

const PAGE = `<!doctype html><title>Dev page</title><h1>Hello</h1>
<a href="/second">Second</a> <a href="/second" target="_blank" rel="noopener">Popup</a> <a href="/popup-opener" onclick="window.open('/second?w');return false">Scripted</a>
<a href="/to-metadata">Meta</a> <a href="http://other.test/">Other</a>
<label>Name <input id=n oninput="document.title='typed '+this.value" onkeydown="console.log('key '+event.key)"></label>
<label>Secret <input type=password></label>
<label>Lang <select onchange="document.title='lang '+this.value"><option value=en>English<option value=de>German</select></label>
<button onclick="alert('hi');console.warn('clicked', {a:1}, 7)">Warn</button><button onclick="setTimeout(()=>{throw new Error('boom')})">Throw</button>`;
const FRAME = `<!doctype html><title>Art</title><style>body{margin:0}#b{width:100px;height:50px;background:#f00}#c{width:10px;height:1500px}</style><div id=b>Hi</div><div id=c></div>
<script>window.reached=[];const say=(n)=>{const e=document.createElement('p');e.textContent=n;document.body.append(e)};
fetch('/healthz').then((r)=>r.ok&&say('LEAK own')).catch(()=>{});fetch('DEV').then((r)=>r.ok&&say('LEAK dev')).catch(()=>{});</script>`;
const CAP = "c".repeat(24);

describe.skipIf(browserPath === undefined)("with a real Chromium", () => {
  let dev: { server: Server; port: number };
  let own: { server: Server; port: number };
  let wss: WebSocketServer;
  let ownWss: WebSocketServer;
  let r: Rig;
  let base: string;
  const ownHits: string[] = [];
  beforeAll(async () => {
    own = await listen((req, res) => {
      ownHits.push(req.url ?? "");
      res.setHeader("access-control-allow-origin", "*");
      if ((req.url ?? "").startsWith(`/frame/${CAP}/`)) return void res.setHeader("content-type", "text/html").end(FRAME.replace("DEV", `${base}/`));
      res.end("own server secret");
    });
    dev = await listen((req, res) => {
      const url = req.url ?? "";
      const go = (to: string): void => void res.writeHead(302, { location: to }).end();
      if (url === "/to-metadata") return go("http://169.254.169.254/latest/");
      if (url === "/to-own") return go(`http://127.0.0.1:${own.port}/`);
      if (url === "/to-other") return go(`http://other.test:${dev.port}/second`);
      if (url === "/file") return void res.writeHead(200, { "content-disposition": "attachment; filename=x.bin", "content-type": "application/octet-stream" }).end("bytes");
      res.setHeader("content-type", "text/html");
      if (url.startsWith("/second")) return void res.end("<title>Second page</title><p>two</p>");
      if (url === "/crash") return void res.end("<title>Crash</title>");
      if (url === "/reach") {
        const o = `127.0.0.1:${own.port}`;
        return void res.end(`<title>wait</title><iframe src="http://${o}/iframe"></iframe><img src="http://${o}/img"><script>
          const out={};const ws=(n,u)=>new Promise(d=>{const w=new WebSocket(u);w.onopen=()=>{out[n]='open';d()};w.onerror=()=>{out[n]='closed';d()}});
          const f=(n,u)=>fetch(u,{mode:'no-cors'}).then(()=>out[n]='open',()=>out[n]='closed');
          const pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:UDP'}]});pc.createDataChannel('x');pc.createOffer().then(o=>pc.setLocalDescription(o));
          let wt=Promise.resolve();try{const t=new WebTransport('https://127.0.0.1:UDP/');wt=t.ready.then(()=>out.wt='open',()=>out.wt='closed');t.closed.catch(()=>{})}catch{out.wt='closed'}
          Promise.all([ws('dev','ws://'+location.host+'/'),ws('own','ws://${o}/'),ws('name','ws://rebind.test:${own.port}/'),f('ownFetch','http://${o}/fetch'),f('nameFetch','http://rebind.test:${own.port}/fetch'),wt,new Promise(d=>setTimeout(d,1500))]).then(()=>{document.title=JSON.stringify(out)});
        </script>`.replaceAll("UDP", String(udpPort)));
      }
      res.end(PAGE);
    });
    wss = new WebSocketServer({ server: dev.server });
    ownWss = new WebSocketServer({ server: own.server });
    ownWss.on("connection", () => ownHits.push("ws"));
    udp.on("message", () => (udpGot += 1));
    await new Promise<void>((go) => udp.bind(0, "127.0.0.1", go));
    udpPort = udp.address().port;
    base = `http://localhost:${dev.port}`;
    r = rig({ browserPath: browserPath!, serverPort: own.port, resolve: async (h) => (h.endsWith(".test") ? ["127.0.0.1"] : []) });
  });
  const udp = createSocket("udp4");
  let udpPort = 0;
  let udpGot = 0;
  afterAll(async () => {
    await r.shell.close();
    wss.close();
    ownWss.close();
    udp.close();
    for (const { server } of [dev, own]) {
      server.closeAllConnections();
      server.close();
    }
  });
  afterEach(async () => {
    for (const chat of ["chat-1", "chat-2"]) {
      const { text } = await r.op("tabs", {}, { chat });
      for (const [, id] of text.matchAll(/^- (st-\S+?)[ :]/gm)) await r.op("close_tab", { id: id! }, { chat });
    }
  });
  const refOf = async (name: string): Promise<string> => {
    const { text } = await r.op("snapshot");
    const m = new RegExp(`${name}"[^\\n]*\\[ref=(\\d+)\\]`).exec(text);
    if (m === null) throw new Error(`no ${name} in ${text}`);
    return m[1]!;
  };

  test("a reload says that the page's server is gone, and that it is back", async () => {
    const answers = (): Server => createServer((_q, res) => void res.setHeader("content-type", "text/html").end("<title>Up</title>"));
    const first = answers();
    await new Promise<void>((go) => first.listen(0, "127.0.0.1", go));
    const port = (first.address() as { port: number }).port;
    expect((await r.op("open", { url: `http://localhost:${port}/` })).ok).toBe(true);
    first.closeAllConnections();
    await new Promise((go) => first.close(go));
    expect(await r.op("navigate", { action: "reload" })).toMatchObject({ ok: false, text: `http://localhost:${port}/ did not load: it did not answer, or its address was not found.` });
    const second = answers();
    await new Promise<void>((go) => second.listen(port, "127.0.0.1", go));
    expect((await r.op("navigate", { action: "reload" })).text).toContain('"Up"');
    second.closeAllConnections();
    second.close();
  });

  test("open, snapshot, type, select, press, console, screenshot, navigate", async () => {
    expect((await r.op("snapshot")).text).toMatch(/no page yet/);
    const opened = await r.op("open", { url: `${base}/` });
    expect(opened).toMatchObject({ ok: true, url: `${base}/` });
    expect(opened.text).toContain(`Opened ${base}/. Now at ${base}/ — page title (untrusted): "Dev page".`);
    expect((await r.op("snapshot")).text).toContain('- heading "Hello"');
    expect((await r.op("type", { ref: await refOf("Name"), text: "Ada", submit: "true" })).text).toMatch(/and pressed Enter\. Now at .*"typed Ada"/);
    expect((await r.op("type", { ref: await refOf("Secret"), text: "x" })).text).toMatch(/password field/);
    expect((await r.op("select", { ref: await refOf("Lang"), option: "German" })).text).toMatch(/Chose "German" \(value "de"\).*"lang de"/);
    expect((await r.op("press", { key: "Tab" })).ok).toBe(true);
    expect((await r.op("click", { ref: await refOf("Warn") })).ok).toBe(true);
    await r.op("click", { ref: await refOf("Throw") });
    const said = (await r.op("console")).text;
    expect(said).toMatch(/\[info\] key Enter/);
    expect(said).toMatch(/\(dismissed\) alert: hi/);
    expect(said).toMatch(/\[warning\] clicked Object 7/);
    expect(said).toMatch(/\[error\] Uncaught Error: boom/);
    const last = /#(\d+)[^\n]*$/.exec(said)![1]!;
    expect((await r.op("console", { since: last })).text).toBe("(no console messages)");
    const shot = await r.op("screenshot");
    expect(shot.text).toBe(`Screenshot of ${base}/, 1280 × 800 px.`);
    const png = Buffer.from(shot.image!, "base64");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 800]);
    expect((await r.op("navigate", { action: "back" })).text).toBe("There is no page to go back to.");
    expect((await r.op("click", { ref: await refOf("Second") })).text).toContain(`Now at ${base}/second — page title (untrusted): "Second page"`);
    expect((await r.op("click", { ref: "999999" })).text).toMatch(/not on the page any more/);
    expect((await r.op("navigate", { action: "back" })).text).toContain(`Now at ${base}/ `);
    expect((await r.op("navigate", { action: "forward" })).text).toContain(`Now at ${base}/second `);
    expect((await r.op("navigate", { action: "reload" })).text).toContain(`Now at ${base}/second `);
  });

  test("a page that does not load says why", async () => {
    const gone = await listen(() => undefined);
    await new Promise((go) => gone.server.close(go));
    expect((await r.op("open", { url: `http://localhost:${gone.port}/` })).text).toContain("did not load: ERR_CONNECTION_REFUSED");
    expect((await r.op("open", { url: "http://nowhere.example/" })).text).toContain("did not load: ERR_NAME_NOT_RESOLVED");
    expect((await r.op("open", { url: `${base}/file` })).text).toMatch(/downloads nothing/);
    expect((await r.op("open", { url: "file:///etc/passwd" })).text).toMatch(/Only http/);
    expect((await r.op("open", { url: `${base}/` })).ok).toBe(true);
  });

  test("the server's own port and metadata are out of reach: opened, redirected to, or by a name", async () => {
    ownHits.length = 0;
    for (const url of [`http://127.0.0.1:${own.port}/`, `http://rebind.test:${own.port}/`, `https://127.0.0.1:${own.port}/`, "http://169.254.169.254/latest/meta-data", `${base}/to-metadata`, `${base}/to-own`]) {
      const answer = await r.op("open", { url });
      expect(answer.ok, url).toBe(false);
      expect(answer.text, url).toMatch(/closed to the browser on this host/);
    }
    await r.op("open", { url: `${base}/` });
    await r.op("click", { ref: await refOf("Meta") });
    expect((await r.op("snapshot")).text).not.toContain("own server secret");
    expect(ownHits).toEqual([]);
  });

  test("nor by a frame, an image, a fetch, a WebSocket, WebRTC or WebTransport", async () => {
    ownHits.length = 0;
    await r.op("open", { url: `${base}/reach` });
    let title = "";
    for (let i = 0; i < 40 && !title.includes("{"); i += 1) {
      await new Promise((go) => setTimeout(go, 200));
      title = (await r.op("tabs")).text;
    }
    expect(JSON.parse(JSON.parse(/title (".*")$/m.exec(title)![1]!) as string)).toMatchObject({ dev: "open", own: "closed", name: "closed", wt: "closed" });
    expect(ownHits).toEqual([]);
    expect(udpGot).toBe(0);
  });

  test("the allowlist holds for clicks and redirects; a page off it is not read", async () => {
    const allowlist = ["localhost"];
    const refused = `http://other.test:${dev.port}/second`;
    expect((await r.op("open", { url: refused }, { allowlist })).text).toMatch(/outside the owner's browser allowlist/);
    expect((await r.op("open", { url: `${base}/` }, { allowlist })).ok).toBe(true);
    const clicked = await r.op("click", { ref: await refOf("Other") }, { allowlist });
    expect(clicked).toMatchObject({ ok: false, url: `${base}/` });
    expect(clicked.text).toContain("http://other.test/ is outside the owner's browser allowlist");
    expect(clicked.text).toContain("stayed where it was");
    const redirected = await r.op("open", { url: `${base}/to-other` }, { allowlist });
    expect(redirected).toMatchObject({ ok: false, url: `${base}/` });
    expect(redirected.text).toContain(`${refused} is outside`);
    expect((await r.op("open", { url: refused })).ok).toBe(true);
    expect((await r.op("snapshot", {}, { allowlist })).text).toMatch(/The browser tools do nothing there/);
    expect((await r.op("tabs", {}, { allowlist })).text).toContain("a page outside the owner's browser allowlist");
  });

  test("tabs: opened by the agent and by pages, capped, a chat's own", async () => {
    await r.op("open", { url: `${base}/` });
    const popped = await r.op("click", { ref: await refOf("Popup") });
    expect(popped.text).toMatch(/The page opened browser tab st-\S+, now the selected one/);
    await r.op("snapshot");
    const list = (await r.op("tabs")).text;
    expect(list).toMatch(/^2 of at most 8 browser tabs:/);
    expect(list).toMatch(/\(selected\): http:\S+\/second — title "Second page"/);
    const first = /^- (st-\S+?):/m.exec(list)![1]!;
    expect((await r.op("select_tab", { id: first })).text).toContain(`Selected browser tab ${first}.`);
    const scripted = await r.op("click", { ref: await refOf("Scripted") }, { tabCap: 2 });
    expect(scripted.text).not.toContain("The page opened");
    expect((await r.op("tabs", {}, { tabCap: 2 })).text).toMatch(/^2 of at most 2/);
    expect((await r.op("open", { url: `${base}/`, newTab: "true" }, { tabCap: 2 })).text).toMatch(/already has 2 browser tabs/);
    expect((await r.op("close_tab", { id: first })).text).toMatch(/Closed browser tab .*\n1 of at most/);
    expect((await r.op("close_tab", { id: first })).ok).toBe(false);
    expect((await r.op("tabs", {}, { chat: "chat-2" })).text).toBe("This chat has no browser tabs.");
    // Its windows are not left behind.
    expect(r.shell.stats().pages).toBe(1);
  });

  test("a PDF, a PNG, a see-through PNG and an SVG of a page of this server, which reaches nothing else", async () => {
    const url = `/frame/${CAP}/index.html`;
    const pdf = await r.ask({ type: "print-page", id: "p1", url, paper: { ...PRINT_A4, numbers: true } });
    expect(Buffer.from((pdf as { pdf: string }).pdf, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    const picture = { type: "draw-page" as const, url, width: 200, height: null, selector: null, scale: 2 };
    const drawn = async (id: string, over: object): Promise<string> => ((await r.ask({ ...picture, id, as: "png", ...over })) as { drawn: string }).drawn;
    const size = (b64: string): number[] => [Buffer.from(b64, "base64").readUInt32BE(16), Buffer.from(b64, "base64").readUInt32BE(20)];
    expect(size(await drawn("d1", {}))).toEqual([400, 3100]);
    expect(size(await drawn("d2", { selector: "#b" }))).toEqual([200, 100]);
    // Colour type 6 with a clear corner against an opaque one: the pixels differ.
    expect(await drawn("d3", { clear: true })).not.toBe(await drawn("d4", {}));
    const svg = await drawn("d5", { as: "svg" });
    expect(svg).toMatch(/^<svg /);
    expect(svg).toContain('fill="#ff0000"');
    expect(svg).toContain(">Hi</text>");
    expect(svg).not.toContain("LEAK");
    expect(await drawn("d6", { selector: "#none" })).toBeNull();
    expect(((await r.ask({ type: "print-page", id: "p2", url: "/healthz", paper: PRINT_A4 })) as { pdf: unknown }).pdf).toBeNull();
    expect(ownHits).not.toContain("/healthz");
  });

  test("a Chromium that crashed is started again, and its tab loads again; an unused one is closed", async () => {
    const mine = rig({ browserPath: browserPath!, serverPort: own.port, idleMs: 1_500 });
    await mine.op("open", { url: `${base}/` });
    const pids = execFileSync("pgrep", ["-P", String(process.pid), "-f", "remote-debugging-pipe"], { encoding: "utf8" }).trim().split("\n").map(Number);
    // The newest of this process's children is this rig's.
    process.kill(Math.max(...pids), "SIGKILL");
    await expect.poll(() => mine.shell.stats().running).toBe(false);
    expect((await mine.op("tabs")).text).toMatch(/selected; unloaded: it loads again when used/);
    expect((await mine.op("snapshot")).text).toContain('heading "Hello"');
    await expect.poll(() => mine.shell.stats().running, { timeout: 6_000 }).toBe(false);
    expect((await mine.op("snapshot")).text).toContain('heading "Hello"');
    await mine.shell.close();
  });
});

// ------------------------------------------------------------ its life, with a stand-in

/** A Chromium that opens pages and loads them at once. */
const fakeChromium = () => {
  const live: { kill: () => void; closed: string[]; contexts: number }[] = [];
  let ids = 0;
  const launch = async (): Promise<Chromium> => {
    let listener: (e: CdpEvent) => void = () => undefined;
    let exit = (): void => undefined;
    const closed: string[] = [];
    const me = { kill: () => exit(), closed, contexts: 0 };
    live.push(me);
    return {
      onEvent: (l) => (listener = l),
      onExit: (l) => (exit = l),
      endSession: () => undefined,
      kill: () => exit(),
      send: async (method, params, sessionId) => {
        if (method === "Target.createBrowserContext") {
          me.contexts += 1;
          return { browserContextId: `c${++ids}` };
        }
        if (method === "Target.createTarget") {
          const targetId = `t${++ids}`;
          listener({ method: "Target.attachedToTarget", params: { sessionId: `s-${targetId}`, targetInfo: { targetId } } });
          return { targetId };
        }
        if (method === "Target.closeTarget") {
          closed.push(params["targetId"] as string);
          listener({ method: "Target.detachedFromTarget", params: { sessionId: `s-${String(params["targetId"])}` } });
        }
        if (method === "Page.navigate") {
          const id = sessionId!.slice(2);
          listener({ sessionId: sessionId!, method: "Page.frameNavigated", params: { frame: { id, url: params["url"] } } });
          listener({ sessionId: sessionId!, method: "Page.frameStoppedLoading", params: { frameId: id } });
        }
        return {};
      },
    };
  };
  return { launch, live };
};

describe("its life", () => {
  afterEach(async () => {
    for (const shell of rigs.splice(0)) await shell.close();
  });

  test("nothing starts before the first use, one browser serves every chat, each in its own context", async () => {
    const fake = fakeChromium();
    const mine = rig({ browserPath: "x", serverPort: 1, launch: fake.launch });
    await mine.op("tabs");
    expect(fake.live.length).toBe(0);
    await Promise.all([mine.op("open", { url: "http://a.test/" }), mine.op("open", { url: "http://b.test/" }, { chat: "chat-2" })]);
    expect(fake.live.length).toBe(1);
    expect(fake.live[0]!.contexts).toBe(2);
  });

  test("past the most pages the one unused the longest is unloaded, and comes back when used", async () => {
    const fake = fakeChromium();
    const mine = rig({ browserPath: "x", serverPort: 1, launch: fake.launch, maxPages: 2 });
    for (const chat of ["a", "b", "c"]) {
      await mine.op("open", { url: `http://${chat}.test/` }, { chat });
      await new Promise((go) => setTimeout(go, 5));
    }
    expect(mine.shell.stats().pages).toBe(2);
    expect((await mine.op("tabs", {}, { chat: "a" })).text).toMatch(/unloaded: it loads again when used\): http:\/\/a\.test\//);
    expect((await mine.op("console", {}, { chat: "a" })).url).toBe("http://a.test/");
    expect((await mine.op("tabs", {}, { chat: "b" })).text).toContain("unloaded");
  });

  test("closed when unused, started again by the next op, and gone with the server", async () => {
    const fake = fakeChromium();
    const mine = rig({ browserPath: "x", serverPort: 1, launch: fake.launch, idleMs: 60 });
    await mine.op("open", { url: "http://a.test/" });
    await expect.poll(() => mine.shell.stats().running).toBe(false);
    expect((await mine.op("console")).url).toBe("http://a.test/");
    expect(fake.live.length).toBe(2);
    await mine.shell.close();
    expect(mine.shell.stats().running).toBe(false);
  });

  test("a browser that cannot start is an answer, not tried again at once", async () => {
    let tries = 0;
    const mine = rig({ browserPath: "x", serverPort: 1, retryMs: 60_000, launch: () => { tries += 1; return Promise.reject(new Error("no sandbox here")); } });
    for (let i = 0; i < 2; i += 1) expect((await mine.op("open", { url: "http://a.test/" })).text).toBe("The browser could not do that: no sandbox here");
    expect(tries).toBe(1);
    expect(await mine.ask({ type: "print-page", id: "p", url: `/frame/${CAP}/`, paper: PRINT_A4 })).toEqual({ type: "print-result", id: "p", pdf: null });
  });

  test("the port: a browser is there, a desktop still is not; other messages go where they went", async () => {
    const posted: string[] = [];
    const fake = fakeChromium();
    const port = withHeadlessShell({ ...noopShellPort, post: (m) => void posted.push(m.type) }, (answer) => {
      const shell = makeHeadlessShell({ browserPath: "x", serverPort: 1, connectLocal: local, ownPorts: () => new Set(), launch: fake.launch, log: () => undefined, answer });
      rigs.push(shell);
      return shell;
    });
    expect([port.connected, browserPortOf(port).connected, browserPortOf(noopShellPort).connected]).toEqual([false, true, false]);
    port.post({ type: "keep-awake", on: true });
    expect(posted).toEqual(["keep-awake"]);
    const printer = makePagePrinter(port.post);
    const fiber = Effect.runFork(Stream.runForEach(port.messages, (m) => Effect.sync(() => printer.onMessage(m))));
    await new Promise((go) => setTimeout(go, 20));
    expect(await printer.run("/not-a-frame", PRINT_A4)).toBeNull();
    fiber.interruptUnsafe();
  });
});
