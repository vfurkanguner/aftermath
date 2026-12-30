// Phase 12, Task 3: the Device tab in the side panel (apps/web/src/side/device). The packaged app
// runs on fixtures only: one simulator in a private device set and one AVD in a private AVD home
// (Task 2's helpers, ruling D-R1); the owner's devices are never listed, booted or shut down. The
// UI is driven the way the owner drives it: the column's launcher card, the picker, the canvas
// (mouse and keys), the button row.
//
// Taps are judged by the device, not by pictures alone: Safari on the fixture loads pages this
// spec serves on loopback (the simulator shares the host's network), and the pages report back
// which cell a tap landed on and what a text field holds. The cell to tap is located in the
// canvas's own pixels (its colour), so the check proves the whole chain: the picture as drawn
// (rotation, letterboxing, Retina scale) and the inverse mapping of the pointer to device points.
//
// How this can fail (written before the code):
// - the kind is missing from the launcher, or opens nothing; the picker lists the owner's devices
//   or misses the fixture; a device that boots shows no `Booting…` and no way to cancel;
// - the stream's `config` is ignored (no decoder), the decoder is fed a delta first (an error,
//   a closed decoder, a frozen canvas), or PNG pictures are drawn out of order;
// - the canvas is stretched instead of letterboxed, so a click maps to the wrong device point;
//   the mapping ignores rotation (taps land in the portrait place after rotating), uses pixels
//   for points (Retina scale), or reads the canvas's backing size instead of its CSS box;
// - the picture is drawn sideways after a rotation (the iOS framebuffer never rotates);
// - keys typed into the focused canvas never reach the device, arrive out of order, or leak
//   app shortcuts; the button row sends the wrong name or nothing;
// - a hidden tab (another chat, another tab, the column closed) keeps its socket open and keeps
//   receiving frames; coming back shows a frozen or blank picture;
// - the device shut down from Terminal mid-stream leaves the tab on a dead picture, a hung or
//   double-closed decoder (console errors), or a helper running;
// - an Android boot shows no progress, its Cancel leaves the emulator booting, PNG pictures never
//   draw, or a drag never reaches the emulator.
//
// Fix round 1 (review): a minimised or hidden window keeps streaming (I1); a stale open answer
// closes the session a newer attempt holds (I3); Android shows a Rotate whose taps cannot be
// mapped (I2; Task 4 confirms the emulator's rotation, so Rotate is back and its taps are proven
// by device-input-mapping-android); a resized column keeps the old Android picture size (M1); a tab hidden during a
// take-over comes back on a dead picture instead of `In use by …` (M5); a draft's device is lost
// when the draft becomes a thread; any test logs a console error (M2).
//
// Evidence holds states, counts, coordinates, reports from the pages and canvas PNGs only.
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test, type WebSocket as PwWebSocket } from "@playwright/test";
import { type Launched } from "./helpers/launch";
import { descendantsOf, psAll } from "./helpers/packaged";
import { DIAGNOSTICS_ENV, FAKE_CLAUDE_AUTH, P9_FIXTURES_DIR } from "./helpers/phase9";
import { draftPanel } from "./helpers/phase10";
import { avdEnv, createAvd } from "./helpers/avd-fixtures.mjs";
import { makeGitRepo } from "./helpers/project";
import { ACTIVITY as TYPING_ACTIVITY, buildTypingApk } from "./fixtures/phase-12/typing-app/build.mjs";
import { appKeyHome, FixtureAdb, nodeShare } from "./helpers/fixture-adb";
import { openColumn, settled } from "./helpers/phase11";
import { p12, sleep } from "./helpers/phase12";
import {
  auditFileOf,
  avdName,
  type AvdHome,
  createAvdFixtures,
  createSimSet,
  destroyAvdFixtures,
  destroySimSet,
  DeviceRpc,
  DeviceStream,
  launchDeviceApp,
  ownerSimStates,
  procsWith,
  type SimSet,
  simState,
  sweepStaleAvdHomes,
  until,
  copyAuditRedacted,
} from "./helpers/phase12-app";

const { evidence, record, writeReport, artifactDir } = p12;

// Copy (plan Global Constraints, verbatim).
const KIND_TITLE = "Device";
const IOS_HEADING = "iOS Simulators";
const ANDROID_HEADING = "Android Emulators";
const BOOTING = "Booting…";

const UI_MS = 15_000;
/** A cold simulator boot through `OpenDevice`: 55 s idle here, the server allows 240 s. */
const OPEN_IOS_MS = 300_000;
/** A cold AVD boot: ≈ 25 s idle, 163 s measured at load 50; the server's own budget is longer. */
const OPEN_ANDROID_MS = 600_000;
const TEST_MS = 900_000;
const ANDROID_TEST_MS = 1_500_000;
/** How long Safari may take to load a page served here and paint it into the stream. */
const PAGE_MS = 90_000;
/** How long a tap's finger rests (Task 1's helper-touch holds 80 ms). */
const TAP_HOLD_MS = 100;
/** How long the page's report of a tap or a keystroke may take to arrive. */
const REPORT_MS = 15_000;
/** A colour matches a cell when every channel is within this of it (H.264 shifts colours a bit). */
const COLOUR_TOLERANCE = 60;
/** Fewer matching pixels than this share of the picture means the cell is not on screen. */
const MIN_CELL_SHARE = 0.01;
/** Every fourth pixel in both directions is enough to find a cell. */
const SAMPLE_STEP = 4;
/** A window of no frames on a hidden tab, while the device animates. */
const HIDDEN_WINDOW_MS = 4_000;
const SWITCH_EVERY_MS = 600;
const SAFARI = "com.apple.mobilesafari";
const SETTINGS = "com.apple.Preferences";
const CONTACTS = "com.apple.MobileAddressBook";
/** A picture with real content: luma spread well above a flat fill. */
const MIN_STDDEV = 8;
/** A locked screen's mean luma is at most this share of the home screen's. */
const LOCKED_SHARE = 0.5;
/** Share of sampled pixels that differ by more than 24 levels: a page changed, or not. */
const MIN_CHANGE = 0.1;

/** The grid page's cells in reading order: id → colour. */
const CELLS: Record<string, [number, number, number]> = {
  c0: [255, 0, 0],
  c1: [0, 200, 0],
  c2: [0, 0, 255],
  c3: [255, 230, 0],
  c4: [255, 0, 255],
  c5: [0, 220, 255],
};

const GRID_PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;overflow:hidden}body{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr 1fr;height:100vh}</style></head><body>
${Object.entries(CELLS)
  .map(([id, [r, g, b]]) => `<div id="${id}" style="background:rgb(${r},${g},${b})"></div>`)
  .join("\n")}
<script>
for (const d of document.querySelectorAll("div")) d.addEventListener("touchstart", () => {
  fetch("/tap?cell=" + d.id + "&w=" + innerWidth + "&h=" + innerHeight, { cache: "no-store" });
}, { passive: true });
</script></body></html>`;

const TYPE_PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%}textarea{box-sizing:border-box;width:100%;height:100vh;font:48px -apple-system;border:0;background:#fff;color:#000}</style></head><body>
<textarea id="t" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
<script>
const t = document.getElementById("t");
t.addEventListener("input", () => fetch("/typed?v=" + encodeURIComponent(t.value), { cache: "no-store" }));
</script></body></html>`;

/** The pages Safari loads, and what they reported. */
class PageServer {
  readonly taps: { cell: string; w: number; h: number }[] = [];
  readonly typed: string[] = [];
  private constructor(private readonly server: Server, readonly port: number) {}

  static async start(): Promise<PageServer> {
    let self: PageServer | null = null;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("cache-control", "no-store");
      if (url.pathname === "/grid" || url.pathname === "/type") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(url.pathname === "/grid" ? GRID_PAGE : TYPE_PAGE);
        return;
      }
      if (url.pathname === "/tap") {
        self?.taps.push({ cell: url.searchParams.get("cell") ?? "", w: Number(url.searchParams.get("w")), h: Number(url.searchParams.get("h")) });
      } else if (url.pathname === "/typed") {
        self?.typed.push(url.searchParams.get("v") ?? "");
      }
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    self = new PageServer(server, address.port);
    return self;
  }

  url(path: string): string {
    return `http://127.0.0.1:${this.port}${path}?r=${Date.now()}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

// Serial on purpose: beforeAll sets up one app and device that every test continues with (device
// lane, one device test at a time).
test.describe.configure({ mode: "serial" });

let sims: SimSet | null = null;
let avds: AvdHome | null = null;
let app: Launched | null = null;
let page: Page | null = null;
let rpc: DeviceRpc | null = null;
let pages: PageServer | null = null;
let ownerSimsBefore: Record<string, string> = {};
const AVD = avdName();
/** A second fixture AVD with a key input device (hw.keyboard=yes): Overview and Power need keys. */
const AVD_K = avdName();
const CHAT_ONE = "Device tab one";
const CHAT_TWO = "Device tab two";
const threads: Record<string, string> = {};
/** The renderer's console errors and page errors, with when they happened. */
const consoleErrors: { at: number; text: string }[] = [];
/** Every `/device` socket the renderer opened, with its received frames. */
const sockets: { url: string; frames: number; media: number; closed: boolean; controls: { type: string; [k: string]: unknown }[]; ws: PwWebSocket }[] = [];

const SIM = (): { udid: string; name: string } => sims!.devices[0]!;
const simctl = (...args: string[]): string =>
  execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, ...args], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });

test.beforeAll(async () => {
  test.setTimeout(TEST_MS);
  sweepStaleAvdHomes();
  ownerSimsBefore = ownerSimStates();
  sims = createSimSet(1);
  // AVD without a keyboard (its buttons go through Aftermath's adb); AVD_K with one.
  avds = createAvdFixtures([AVD], [AVD]);
  createAvd(avds.dir, AVD_K, { keyboard: true });
  pages = await PageServer.start();
  // The scripted agent (phase 9's fixtures): the draft → thread test sends a first message.
  app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES_DIR, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV });
  page = app.page;
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push({ at: Date.now(), text: m.text().slice(0, 300) });
  });
  page.on("pageerror", (e) => consoleErrors.push({ at: Date.now(), text: `pageerror: ${e.message.slice(0, 300)}` }));
  page.on("websocket", (ws) => {
    if (!new URL(ws.url()).pathname.startsWith("/device")) return;
    const entry = { url: ws.url(), frames: 0, media: 0, closed: false, controls: [] as { type: string; [k: string]: unknown }[], ws };
    sockets.push(entry);
    ws.on("framereceived", ({ payload }) => {
      entry.frames += 1;
      // `DEVICE_MSG_JSON` (1): a control message.
      // `DEVICE_MSG_AVC` (2) and `DEVICE_MSG_IMAGE` (3): pictures.
      if (typeof payload !== "string" && (payload[0] === 2 || payload[0] === 3)) entry.media += 1;
      if (typeof payload !== "string" && payload[0] === 1) {
        try {
          entry.controls.push(JSON.parse(payload.subarray(1).toString("utf8")) as { type: string });
        } catch {}
      }
    });
    ws.on("close", () => {
      entry.closed = true;
    });
  });
  rpc = await DeviceRpc.open(page);
  const repo = makeGitRepo();
  // The server resolves git once at boot; a resolution that overran its deadline under load is
  // asked once more by the next git call (Task 2), so one retry of exactly that is allowed.
  let added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  const projectId = (added.value as { id: string }).id;
  for (const title of [CHAT_ONE, CHAT_TWO]) {
    const thread = await rpc.ok<{ id: string }>("CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title });
    threads[title] = thread.id;
    await expect(page.getByTestId("thread-row").filter({ hasText: title }).first()).toBeVisible({ timeout: UI_MS });
  }
});

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup();
  // The device-call audit goes into the evidence before the fixture dir (where it lives) is swept.
  if (avds !== null && existsSync(auditFileOf(avds))) {
    mkdirSync(artifactDir, { recursive: true });
    copyAuditRedacted(avds, join(artifactDir, "device-audit.tsv"));
  }
  if (avds !== null) destroyAvdFixtures(avds);
  if (sims !== null) destroySimSet(sims);
  await pages?.close();
  writeReport();
});

/** Review M2: every test also fails on a renderer console error or page error during it. */
let errorsAtStart = 0;
test.beforeEach(() => {
  errorsAtStart = consoleErrors.length;
});

test.afterEach(async ({}, info) => {
  const errors = consoleErrors.slice(errorsAtStart);
  try {
    expect(errors, `${info.title}: console errors`).toEqual([]);
  } finally {
    record(info.title, errors.length > 0 ? "failed" : (info.status ?? "unknown"), info.duration);
  }
});

// ---------------------------------------------------------------- driving the UI

const P = (): Page => page!;
const tabRoot = () => P().getByTestId("device-tab");
const canvas = () => P().getByTestId("device-canvas");

async function openChat(title: string): Promise<void> {
  await P().getByTestId("thread-row").filter({ hasText: title }).first().click();
  await expect(P().locator(`[data-testid="chat-panel"][data-thread-id="${threads[title]}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
}

/** The chat's column shows a Device tab (a new one through the launcher when there is none). */
async function deviceTabIn(title: string): Promise<void> {
  await openChat(title);
  await openColumn(P());
  if ((await tabRoot().count()) > 0) return;
  const card = P().locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await P().getByTestId("side-new-tab").click();
  await expect(card).toHaveText(new RegExp(KIND_TITLE));
  await card.click();
  await expect(tabRoot()).toBeVisible({ timeout: UI_MS });
}

/** A new launcher tab in the column, in front of the Device tab. */
async function showOtherTab(): Promise<void> {
  await P().getByTestId("side-new-tab").click();
  await expect(tabRoot()).toHaveCount(0, { timeout: UI_MS });
}

/** Closes the tab in front: the Device tab beside it shows again. */
async function closeOtherTab(): Promise<void> {
  const id = await P().locator('[data-testid="side-tab"][aria-selected="true"]').getAttribute("data-tab-id");
  await P().locator(`[data-testid="side-tab-close"][data-tab-id="${id}"]`).click();
}

/** Picks the fixture simulator from the picker and waits for its live picture. */
async function openSim(): Promise<{ sawBooting: boolean }> {
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  const row = P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  await row.click();
  let sawBooting = false;
  const deadline = Date.now() + OPEN_IOS_MS;
  for (;;) {
    const state = await tabRoot().getAttribute("data-state");
    if (state === "opening" && (await P().getByTestId("device-booting").textContent())?.includes(BOOTING)) sawBooting = true;
    if (state === "live") break;
    if (state !== "opening") throw new Error(`the tab went ${state} instead of live`);
    if (Date.now() > deadline) throw new Error("no live picture in time");
    await sleep(500);
  }
  await expect.poll(() => framesDrawn(), { timeout: UI_MS }).toBeGreaterThan(0);
  return { sawBooting };
}

const framesDrawn = async (): Promise<number> => Number((await P().getByTestId("device-view").getAttribute("data-frames").catch(() => "0")) ?? "0");

type CanvasFacts = {
  width: number;
  height: number;
  rect: { left: number; top: number; width: number; height: number };
  cells: Record<string, { x: number; y: number; share: number } | null>;
  mean: number;
  stddev: number;
  /** A downsampled luma copy (every SAMPLE_STEP-th pixel) for change checks. */
  luma: number[];
};

/** The canvas's picture as drawn: where each grid colour is, and its luma. */
const canvasFacts = (): Promise<CanvasFacts> =>
  canvas().evaluate(
    (el, args) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext("2d");
      const r = c.getBoundingClientRect();
      const out = {
        width: c.width,
        height: c.height,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        cells: {} as Record<string, { x: number; y: number; share: number } | null>,
        mean: 0,
        stddev: 0,
        luma: [] as number[],
      };
      if (ctx === null || c.width === 0 || c.height === 0) return out;
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      const sums: Record<string, { x: number; y: number; n: number }> = {};
      for (const id of Object.keys(args.cells)) sums[id] = { x: 0, y: 0, n: 0 };
      let n = 0;
      let sum = 0;
      let sq = 0;
      for (let y = 0; y < c.height; y += args.step) {
        for (let x = 0; x < c.width; x += args.step) {
          const i = (y * c.width + x) * 4;
          const pr = data[i]!;
          const pg = data[i + 1]!;
          const pb = data[i + 2]!;
          const l = 0.299 * pr + 0.587 * pg + 0.114 * pb;
          out.luma.push(Math.round(l));
          n += 1;
          sum += l;
          sq += l * l;
          for (const [id, [cr, cg, cb]] of Object.entries(args.cells)) {
            if (Math.abs(pr - cr) <= args.tol && Math.abs(pg - cg) <= args.tol && Math.abs(pb - cb) <= args.tol) {
              const s = sums[id]!;
              s.x += x;
              s.y += y;
              s.n += 1;
            }
          }
        }
      }
      out.mean = sum / Math.max(1, n);
      out.stddev = Math.sqrt(Math.max(0, sq / Math.max(1, n) - out.mean * out.mean));
      for (const [id, s] of Object.entries(sums)) {
        out.cells[id] = s.n / Math.max(1, n) < args.minShare ? null : { x: s.x / s.n, y: s.y / s.n, share: s.n / n };
      }
      return out;
    },
    { cells: CELLS, step: SAMPLE_STEP, tol: COLOUR_TOLERANCE, minShare: MIN_CELL_SHARE },
  );

/** Share of sampled pixels whose luma differs by more than 24 between two pictures of one size. */
const changeShare = (a: CanvasFacts, b: CanvasFacts): number => {
  if (a.luma.length !== b.luma.length || a.luma.length === 0) return 1;
  let changed = 0;
  for (let i = 0; i < a.luma.length; i += 1) if (Math.abs(a.luma[i]! - b.luma[i]!) > 24) changed += 1;
  return changed / a.luma.length;
};

/** Writes the canvas's picture as `<name>.png` into the phase's artifacts. */
async function canvasPng(name: string): Promise<string> {
  const url = await canvas().evaluate((el) => (el as HTMLCanvasElement).toDataURL("image/png"));
  mkdirSync(artifactDir, { recursive: true });
  const file = join(artifactDir, `${name}.png`);
  writeFileSync(file, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  return `artifacts/phase-12/${name}.png`;
}

/** The client point of a canvas pixel. */
const clientPoint = (f: CanvasFacts, px: { x: number; y: number }): { x: number; y: number } => ({
  x: f.rect.left + (px.x / f.width) * f.rect.width,
  y: f.rect.top + (px.y / f.height) * f.rect.height,
});

/** Waits until the canvas shows every grid cell. */
async function gridShown(ms = PAGE_MS): Promise<CanvasFacts> {
  const deadline = Date.now() + ms;
  for (;;) {
    const f = await canvasFacts();
    if (Object.values(f.cells).every((c) => c !== null)) return f;
    if (Date.now() > deadline) throw new Error(`the grid page is not on the canvas: ${JSON.stringify(f.cells)}`);
    await sleep(500);
  }
}

/** Clicks the canvas where `cell` is drawn and returns the cell the page says was tapped. */
async function tapCell(cell: string): Promise<{ tapped: string; at: { x: number; y: number }; page: { w: number; h: number } }> {
  const f = await gridShown();
  const at = clientPoint(f, f.cells[cell]!);
  const before = pages!.taps.length;
  // A finger rests a moment: a zero-length touch is not a tap to iOS.
  await P().mouse.move(at.x, at.y);
  await P().mouse.down();
  await sleep(TAP_HOLD_MS);
  await P().mouse.up();
  await until(() => pages!.taps.length > before, REPORT_MS, `the page's report of the tap on ${cell}`).catch(async (error: unknown) => {
    await canvasPng(`tap-failed-${cell}`);
    throw error;
  });
  const tap = pages!.taps[pages!.taps.length - 1]!;
  return { tapped: tap.cell, at, page: { w: tap.w, h: tap.h } };
}

/** Switches the fixture between two apps for `ms`, so its screen keeps changing. */
async function animate(ms: number): Promise<void> {
  const end = Date.now() + ms;
  let flip = false;
  while (Date.now() < end) {
    simctl("launch", SIM().udid, flip ? SETTINGS : CONTACTS);
    flip = !flip;
    await sleep(SWITCH_EVERY_MS);
  }
}

const deviceSockets = () => sockets.filter((s) => s.url.includes("/device"));
const liveSockets = () => deviceSockets().filter((s) => !s.closed);
/** Pictures (H.264 units, PNGs) the renderer's device sockets received; control messages are not counted. */
const framesOnSockets = () => deviceSockets().reduce((n, s) => n + s.media, 0);

const helpersFor = (udid: string) => procsWith("aftermath-device-helper").filter((p) => p.command.includes(udid));

/** The owner's simulators are as they were (only states this app could have changed are compared). */
function expectOwnerSimsUntouched(): void {
  const now = ownerSimStates();
  for (const [udid, state] of Object.entries(ownerSimsBefore)) {
    if (now[udid] === state) continue;
    // Another session may boot or shut down its own simulators; none of ours may name one.
    expect(helpersFor(udid), `an app helper acts on owner simulator ${udid}`).toEqual([]);
  }
}

// ---------------------------------------------------------------- tests

/** The server's established TCP connections on its own port (the renderer's sockets and ours). */
function serverConnections(): number {
  const port = new URL(rpc!.serverUrl).port;
  const pid = execFileSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim().split("\n")[0]!;
  let out = "";
  try {
    out = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:ESTABLISHED"], { encoding: "utf8" });
  } catch {
    return 0;
  }
  return out.split("\n").filter((l) => l.includes(`:${port}->`)).length;
}

/** CPU seconds the fixture's helper has used (ps cputime), or null without one. */
function helperCpu(): number | null {
  const h = helpersFor(SIM().udid)[0];
  if (h === undefined) return null;
  const t = execFileSync("/bin/ps", ["-o", "time=", "-p", String(h.pid)], { encoding: "utf8" }).trim();
  const parts = t.split(":").map(Number);
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** The chat's Device tab live on the fixture simulator (taking it over when another chat has it). */
async function liveIn(title: string): Promise<void> {
  await deviceTabIn(title);
  const deadline = Date.now() + OPEN_IOS_MS;
  for (;;) {
    const state = await tabRoot().getAttribute("data-state");
    if (state === "live") return;
    if (state === "in-use") await P().getByTestId("device-take-over").click();
    else if (state === "picker") await P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`).click();
    if (Date.now() > deadline) throw new Error(`no live device in ${title}`);
    await sleep(500);
  }
}

test("device-tab-ios", async () => {
  test.setTimeout(TEST_MS);
  await deviceTabIn(CHAT_ONE);
  // The picker: both headings, the fixture simulator and the fixture AVD, nothing of the owner's.
  await expect(P().getByRole("heading", { name: IOS_HEADING })).toBeVisible({ timeout: UI_MS });
  await expect(P().getByRole("heading", { name: ANDROID_HEADING })).toBeVisible();
  const rows = await P().getByTestId("device-row").evaluateAll((els) =>
    els.map((e) => ({ platform: e.getAttribute("data-platform"), id: e.getAttribute("data-id"), state: e.getAttribute("data-state") })),
  );
  expect(rows.filter((r) => r.platform === "ios").map((r) => r.id)).toEqual([SIM().udid]);
  expect(rows.filter((r) => r.platform === "android").map((r) => r.id).sort()).toEqual([AVD, AVD_K].sort());
  await P().screenshot({ path: join(artifactDir, "device-tab-ios--picker.png") });

  const { sawBooting } = await openSim();
  expect(sawBooting, "a cold boot shows Booting…").toBe(true);
  expect(simState(sims!.set, SIM().udid)).toBe("booted");
  // Settings, through the device: the canvas shows it (a real picture, not a fill).
  simctl("launch", SIM().udid, SETTINGS);
  let facts: CanvasFacts | null = null;
  await expect
    .poll(async () => (facts = await canvasFacts()).stddev, { timeout: PAGE_MS, intervals: [500] })
    .toBeGreaterThan(MIN_STDDEV);
  // Settings has drawn its list (a launching app shows a blank page first): its rows are text.
  await expect
    .poll(async () => (facts = await canvasFacts()).luma.filter((l) => l < 128).length / facts.luma.length, { timeout: PAGE_MS, intervals: [500] })
    .toBeGreaterThan(0.03);
  await sleep(2_000);
  facts = await canvasFacts();
  // Letterboxed to the device's aspect: the canvas's CSS box has the picture's aspect.
  const f = facts!;
  expect(Math.abs(f.rect.width / f.rect.height - f.width / f.height)).toBeLessThan(0.02);
  const png = await canvasPng("device-tab-ios");
  const view = P().getByTestId("device-view");
  evidence("device-tab-ios", {
    rows,
    sawBooting,
    canvas: { width: f.width, height: f.height, cssWidth: Math.round(f.rect.width), cssHeight: Math.round(f.rect.height) },
    stats: { mean: f.mean, stddev: f.stddev },
    frames: await framesDrawn(),
    platform: await view.getAttribute("data-platform"),
    codec: await view.getAttribute("data-codec"),
    png,
  });
  expectOwnerSimsUntouched();
});

test("device-input-mapping", async () => {
  test.setTimeout(TEST_MS);
  // Review Focus 5: taps land where clicked in portrait and after rotating, at two panel widths
  // that are not the device's aspect (the column's default, and maximised).
  // Live on its own, not only after device-tab-ios: `--failed` reruns this test without the test
  // before it when that one passed (full run 3's rerun found no Device tab at all).
  await liveIn(CHAT_ONE);
  simctl("openurl", SIM().udid, pages!.url("/grid"));
  const results: { orientation: string; width: string; cell: string; tapped: string; at: { x: number; y: number }; page: { w: number; h: number } }[] = [];
  const layouts: Record<string, Record<string, { x: number; y: number } | null>> = {};
  const maximise = P().getByTestId("side-panel-maximise");
  // The rotate button's cycle: portrait, landscape-left, landscape-right, portrait.
  for (const orientation of ["portrait", "landscape-left", "landscape-right"] as const) {
    if (orientation !== "portrait") {
      await P().getByTestId("device-rotate").click();
      await expect(P().getByTestId("device-view")).toHaveAttribute("data-orientation", orientation, { timeout: UI_MS });
    }
    for (const width of ["column", "maximised"] as const) {
      if ((width === "maximised") !== ((await maximise.getAttribute("aria-pressed")) === "true")) {
        await maximise.click();
        await settled(P());
      }
      // Upright: the page's first cell is drawn top-left of its last, whatever the rotation (the
      // page reflows once the device has turned: until then the old layout shows turned).
      const upright = (g: CanvasFacts): boolean => g.cells.c0!.x < g.cells.c5!.x && g.cells.c0!.y < g.cells.c5!.y;
      let f = await gridShown();
      const uprightBy = Date.now() + PAGE_MS;
      while (!upright(f)) {
        if (Date.now() > uprightBy) {
          await canvasPng(`device-input-mapping--not-upright-${orientation}-${width}`);
          throw new Error(`${orientation}/${width}: the grid is not upright: ${JSON.stringify(f.cells)}`);
        }
        await sleep(500);
        f = await gridShown();
      }
      await sleep(1_000);
      f = await gridShown();
      expect(upright(f), `${orientation}/${width}: upright after settling`).toBe(true);
      // Not the device's aspect: the canvas is letterboxed inside the body, never stretched.
      expect(Math.abs(f.rect.width / f.rect.height - f.width / f.height)).toBeLessThan(0.02);
      layouts[`${orientation}/${width}`] = Object.fromEntries(Object.entries(f.cells).map(([k, v]) => [k, v === null ? null : { x: Math.round(v.x), y: Math.round(v.y) }]));
      for (const cell of ["c0", "c3", "c5"]) {
        const r = await tapCell(cell);
        results.push({ orientation, width, cell, ...r });
        expect(r.tapped, `${orientation}/${width}: tapped ${cell}`).toBe(cell);
      }
      await canvasPng(`device-input-mapping--${orientation}-${width}`);
    }
  }
  // Back to portrait and the column's width for the next tests.
  await P().getByTestId("device-rotate").click();
  await expect(P().getByTestId("device-view")).toHaveAttribute("data-orientation", "portrait", { timeout: UI_MS });
  if ((await maximise.getAttribute("aria-pressed")) === "true") await maximise.click();
  evidence("device-input-mapping", { results, layouts });
});

test("device-typing", async () => {
  test.setTimeout(TEST_MS);
  simctl("openurl", SIM().udid, pages!.url("/type"));
  // The text page is white: wait for it, then tap its field through the canvas to focus it.
  await expect.poll(async () => (await canvasFacts()).mean, { timeout: PAGE_MS, intervals: [500] }).toBeGreaterThan(200);
  const before = await canvasFacts();
  const box = await canvas().boundingBox();
  await P().mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await sleep(1_500);
  // Keys go to the device while the canvas has focus.
  await expect(canvas()).toBeFocused();
  const TEXT = "aftermath 12";
  await P().keyboard.type(TEXT, { delay: 60 });
  await until(() => pages!.typed.includes(TEXT), REPORT_MS, `the field to hold "${TEXT}"`);
  await sleep(1_000);
  const after = await canvasFacts();
  // Visible: the field's pixels changed where the text is drawn.
  expect(changeShare(before, after)).toBeGreaterThan(0.002);
  // Backspace reaches the device too.
  await P().keyboard.press("Backspace");
  await until(() => pages!.typed.includes(TEXT.slice(0, -1)), REPORT_MS, "the field after a backspace");
  const png = await canvasPng("device-typing");
  evidence("device-typing", { typed: pages!.typed, png });
});

test("device-buttons", async () => {
  test.setTimeout(TEST_MS);
  simctl("openurl", SIM().udid, pages!.url("/grid"));
  const grid = await gridShown();
  // Home leaves Safari: the grid is gone from the picture.
  await P().locator('[data-testid="device-button"][data-name="home"]').click();
  let home: CanvasFacts | null = null;
  await expect
    .poll(async () => Object.values((home = await canvasFacts()).cells).filter((c) => c !== null).length, { timeout: PAGE_MS, intervals: [500] })
    .toBeLessThan(3);
  expect(changeShare(grid, home!)).toBeGreaterThan(MIN_CHANGE);
  await canvasPng("device-buttons--home");
  // Lock turns the screen off; Home wakes it again.
  await P().locator('[data-testid="device-button"][data-name="lock"]').click();
  let locked: CanvasFacts | null = null;
  // The simulator dims to its lock screen rather than going black: judged against the home screen.
  await expect
    .poll(async () => (locked = await canvasFacts()).mean, { timeout: PAGE_MS, intervals: [500] })
    .toBeLessThan(home!.mean * LOCKED_SHARE);
  await canvasPng("device-buttons--lock");
  await P().locator('[data-testid="device-button"][data-name="home"]').click();
  let woken: CanvasFacts | null = null;
  await expect.poll(async () => changeShare(locked!, (woken = await canvasFacts())), { timeout: PAGE_MS, intervals: [500] }).toBeGreaterThan(MIN_CHANGE);
  // The iOS row names only iOS buttons.
  const names = await P().getByTestId("device-button").evaluateAll((els) => els.map((e) => e.getAttribute("data-name")));
  expect(names.sort()).toEqual(["home", "lock"]);
  // Unlock for the tests that follow: a swipe up from the bottom edge (a drag on the canvas).
  const box = (await canvas().boundingBox())!;
  await P().mouse.move(box.x + box.width / 2, box.y + box.height * 0.97);
  await P().mouse.down();
  for (let i = 1; i <= 10; i += 1) await P().mouse.move(box.x + box.width / 2, box.y + box.height * (0.97 - i * 0.06));
  await P().mouse.up();
  evidence("device-buttons", { names, homeChange: changeShare(grid, home!), homeMean: home!.mean, lockedMean: locked!.mean, wokenChange: changeShare(locked!, woken!) });
});

test("device-hidden-stops-stream", async () => {
  test.setTimeout(TEST_MS);
  await expect(tabRoot()).toHaveAttribute("data-state", "live");
  const visibleBefore = framesOnSockets();
  await animate(2_000);
  const visibleFrames = framesOnSockets() - visibleBefore;
  expect(visibleFrames, "frames arrive while the tab shows").toBeGreaterThan(0);

  const windows: Record<string, { frames: number; liveSockets: number; serverConnections: number; helperCpuS: number | null }> = {};
  // The server's side: its established connections drop by the stream's one while hidden, and
  // the helper (paused once no socket is attached) spends next to no CPU.
  const visibleConnections = serverConnections();
  const cpu0 = helperCpu();
  const tc0 = Date.now();
  await animate(HIDDEN_WINDOW_MS);
  const visibleCpuS = cpu0 === null ? null : (helperCpu() ?? cpu0) - cpu0;
  const visibleMs = Date.now() - tc0;
  const hiddenWindow = async (name: string): Promise<void> => {
    const start = framesOnSockets();
    const cpu = helperCpu();
    await animate(HIDDEN_WINDOW_MS);
    windows[name] = {
      frames: framesOnSockets() - start,
      liveSockets: liveSockets().length,
      serverConnections: serverConnections(),
      helperCpuS: cpu === null ? null : (helperCpu() ?? cpu) - cpu,
    };
  };
  // 1. Another tab of the column (one strip for every chat): the view unmounts, its socket closes, no frame arrives.
  await showOtherTab();
  await until(() => liveSockets().length === 0, UI_MS, "the device socket to close (another tab)");
  await hiddenWindow("other-tab");
  // The server alone, with the tab's view gone: two sockets in turn on a fresh capability of
  // chat one's session must each get H.264 units (a re-attach resumes the stream).
  const reattach: number[] = [];
  for (let i = 0; i < 2; i += 1) {
    const granted = await rpc!.ok<{ stream: string }>("OpenDevice", { platform: "ios", id: SIM().udid, chatKey: threads[CHAT_ONE] });
    const direct = await DeviceStream.open(rpc!.serverUrl, granted.stream);
    await animate(2_000);
    reattach.push(direct.units.length);
    direct.close();
    await sleep(500);
  }
  expect(reattach.every((n) => n > 0), `units on re-attached server sockets: ${JSON.stringify(reattach)}`).toBe(true);
  // Back: a new socket, a picture again.
  await closeOtherTab();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  const resumed = framesOnSockets();
  await animate(2_000);
  expect(framesOnSockets() - resumed, "frames again after coming back").toBeGreaterThan(0);

  // 2. The column closed.
  await P().getByTestId("toggle-side-panel").click();
  await settled(P());
  await until(() => liveSockets().length === 0, UI_MS, "the device socket to close (column closed)");
  await hiddenWindow("column-closed");
  await openColumn(P());
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });

  // 3. The window minimised, then hidden (Cmd+H): the main process's own events, emitted on the
  // hidden test window (a real minimise would put a window on the owner's screen).
  const emit = (event: "minimize" | "restore" | "hide" | "show") =>
    app!.app.evaluate(({ BrowserWindow }, e) => {
      BrowserWindow.getAllWindows()[0]!.emit(e);
    }, event);
  for (const [away, back] of [["minimize", "restore"], ["hide", "show"]] as const) {
    await until(() => liveSockets().length === 1, UI_MS, `the device socket before ${away}`);
    await emit(away);
    await until(() => liveSockets().length === 0, UI_MS, `the device socket to close (${away})`);
    await hiddenWindow(away === "minimize" ? "window-minimised" : "window-hidden");
    await emit(back);
    await until(() => liveSockets().length === 1, UI_MS, `the device socket after ${back}`);
    const again = framesOnSockets();
    await animate(2_000);
    const facts = async (): Promise<string> =>
      JSON.stringify({
        sockets: deviceSockets().slice(-3).map((x) => ({ frames: x.frames, closed: x.closed, controls: x.controls.slice(-3) })),
        state: await tabRoot().getAttribute("data-state"),
        drawn: await framesDrawn(),
        visibility: await P().evaluate(() => document.visibilityState),
      });
    expect(framesOnSockets() - again, `frames again after ${back}: ${await facts()}`).toBeGreaterThan(0);
  }

  // 4. A view that mounts while the window is already minimised (re-review N1): the tab is shown
  // again under a minimised window (its server probe lands, the view mounts) and must not stream.
  await emit("minimize");
  await until(() => liveSockets().length === 0, UI_MS, "the device socket to close (minimise before the remount)");
  await showOtherTab();
  await closeOtherTab();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  await hiddenWindow("mounted-minimised");
  await emit("restore");
  await until(() => liveSockets().length === 1, UI_MS, "the device socket after the restore");
  const afterMount = framesOnSockets();
  await animate(2_000);
  expect(framesOnSockets() - afterMount, "frames after restoring a view that mounted minimised").toBeGreaterThan(0);

  for (const [name, w] of Object.entries(windows)) {
    expect(w.frames, `${name}: frames while hidden`).toBe(0);
    expect(w.liveSockets, `${name}: open device sockets while hidden`).toBe(0);
    expect(w.serverConnections, `${name}: the server's connections while hidden`).toBe(visibleConnections - 1);
  }
  evidence("device-hidden-stops-stream", { reattach, visibleFrames, visibleConnections, visibleCpuS, visibleMs, windows, sockets: deviceSockets().length });
});

test("device-stale-answer", async () => {
  test.setTimeout(TEST_MS);
  // Review I3: an OpenDevice answer that lands after its attempt was cancelled can carry the very
  // session the next attempt is granted (the server hands a chat its own session back), and must
  // not close it. Cancelling a real boot never gets there: the server ends the session of a
  // cancelled open (measured: the next open gets a new one). So the first answer is held back in
  // the renderer (the diagnostics-only `__aftermathHoldNextOpenMs`): the server has answered it,
  // so Cancel finds nothing booting; the device is picked again and granted the same session; the
  // held answer then lands, stale, carrying it. The precondition is asserted from the store's own
  // landing log: two answers with the session the view shows, both landed after Cancel.
  const WAIT_BEFORE_CANCEL_MS = [2_500, 5_000, 8_000];
  const HOLD_PAST_CANCEL_MS = 6_000;
  type Landed = { at: number; session: string | null };
  const tries: { waitMs: number; landed: Landed[]; cancelAt: number; viewSession: string | null; race: boolean }[] = [];
  for (const waitMs of WAIT_BEFORE_CANCEL_MS) {
    await liveIn(CHAT_ONE);
    await P().getByTestId("device-close").click();
    await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
    const row = P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`);
    await expect(row).toHaveAttribute("data-state", "booted", { timeout: UI_MS });
    await sleep(2_000);
    await P().evaluate((ms) => {
      const w = window as unknown as { __aftermathHoldNextOpenMs?: number; __aftermathLandedOpens?: unknown[] };
      w.__aftermathHoldNextOpenMs = ms;
      w.__aftermathLandedOpens = [];
    }, waitMs + HOLD_PAST_CANCEL_MS);
    await row.click();
    await expect(tabRoot()).toHaveAttribute("data-state", "opening");
    await sleep(waitMs);
    const cancelAt = Date.now();
    await P().getByTestId("device-cancel").click();
    await expect(tabRoot()).toHaveAttribute("data-state", "picker");
    await row.click();
    await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: OPEN_IOS_MS });
    const viewSession = await P().getByTestId("device-view").getAttribute("data-session-id");
    const landedNow = (): Promise<Landed[]> =>
      P().evaluate(() => ((window as unknown as { __aftermathLandedOpens?: { at: number; session: string | null }[] }).__aftermathLandedOpens ?? []).slice());
    await expect.poll(async () => (await landedNow()).length, { timeout: HOLD_PAST_CANCEL_MS + waitMs + UI_MS }).toBe(2);
    const landed = await landedNow();
    const race = landed.length === 2 && landed.every((x) => x.session !== null && x.session === viewSession && x.at > cancelAt);
    tries.push({ waitMs, landed, cancelAt, viewSession, race });
    if (!race) continue;
    // The stale answer has landed: the session must stay live and keep streaming.
    await sleep(4_000);
    await expect(tabRoot()).toHaveAttribute("data-state", "live");
    expect(await P().getByTestId("device-view").getAttribute("data-session-id")).toBe(viewSession);
    const before = framesOnSockets();
    await animate(2_000);
    expect(framesOnSockets() - before, "the session still streams after the stale answer").toBeGreaterThan(0);
    evidence("device-stale-answer", { tries, stillLive: true });
    return;
  }
  evidence("device-stale-answer", { tries, stillLive: null });
  throw new Error(`the race was not reached in ${tries.length} tries: ${JSON.stringify(tries)}`);
});

test("device-in-use-take-over", async () => {
  test.setTimeout(TEST_MS);
  // One device, one owner: chat two sees chat one's device as in use and takes it over; chat
  // one, shown again, says chat two has it (its tab was hidden during the take-over).
  await liveIn(CHAT_ONE);
  const tabOfOne = await tabRoot().getAttribute("data-tab-id");
  // The column's strip is shared by every chat: chat two gets a Device tab of its own.
  await openChat(CHAT_TWO);
  await showOtherTab();
  await P().locator('[data-testid="side-kind-card"][data-kind="device"]').click();
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`).click();
  await expect(P().getByTestId("device-in-use")).toContainText(`In use by ${CHAT_ONE}`, { timeout: UI_MS });
  await expect(P().getByTestId("device-take-over")).toHaveText("Take over");
  await P().screenshot({ path: join(artifactDir, "device-in-use-take-over--in-use.png") });
  await P().getByTestId("device-take-over").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  const before = framesOnSockets();
  await animate(2_000);
  expect(framesOnSockets() - before, "chat two streams after taking over").toBeGreaterThan(0);
  // Chat one again: its tab asks the server and shows who has the device now.
  await openChat(CHAT_ONE);
  await P().locator(`[data-testid="side-tab"][data-tab-id="${tabOfOne}"]`).click();
  await expect(P().getByTestId("device-in-use")).toContainText(`In use by ${CHAT_TWO}`, { timeout: UI_MS });
  await P().screenshot({ path: join(artifactDir, "device-in-use-take-over--shown-again.png") });
  await P().getByTestId("device-take-over").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  // Re-review N4: taken over while the window is minimised (as Claude's tools may, for another
  // chat): shown again, the tab asks first and says who has the device, with no dead socket dialled
  // (a 404 handshake would be a console error, which afterEach fails on).
  const emit = (event: "minimize" | "restore") =>
    app!.app.evaluate(({ BrowserWindow }, e) => {
      BrowserWindow.getAllWindows()[0]!.emit(e);
    }, event);
  const session = await P().getByTestId("device-view").getAttribute("data-session-id");
  await emit("minimize");
  await until(() => liveSockets().length === 0, UI_MS, "the device socket to close (minimise)");
  await rpc!.ok("TakeOverDevice", { deviceSessionId: session, chatKey: threads[CHAT_TWO] });
  const socketsBefore = deviceSockets().length;
  await emit("restore");
  await expect(P().getByTestId("device-in-use")).toContainText(`In use by ${CHAT_TWO}`, { timeout: UI_MS });
  expect(deviceSockets().length, "no socket dialled to the dead capability").toBe(socketsBefore);
  await P().getByTestId("device-take-over").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  evidence("device-in-use-take-over", { shownAgain: `In use by ${CHAT_TWO}`, takenWhileMinimised: `In use by ${CHAT_TWO}` });
});

test("device-draft-to-thread", async () => {
  test.setTimeout(TEST_MS);
  // A draft's Device tab keeps its device when the first message makes the draft a thread: the
  // server's owner moves from the draft's key to the thread's.
  await openChat(CHAT_ONE);
  await P().keyboard.press("Meta+KeyT");
  const draft = draftPanel(P());
  await expect(draft).toBeVisible({ timeout: UI_MS });
  const draftKey = `draft:${await draft.getAttribute("data-panel-id")}`;
  await openColumn(P());
  const card = P().locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await P().getByTestId("side-new-tab").click();
  await card.click();
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`).click();
  await expect(P().getByTestId("device-in-use")).toContainText(`In use by ${CHAT_ONE}`, { timeout: UI_MS });
  await P().getByTestId("device-take-over").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  const session = await P().getByTestId("device-view").getAttribute("data-session-id");
  const tabId = await tabRoot().getAttribute("data-tab-id");
  // The first message.
  await draft.getByTestId("composer-input").fill("echo device");
  await draft.getByTestId("composer-send").click();
  // The server now names a thread, not the draft, as the owner (asked as the draft: in use).
  let owner = "";
  await expect
    .poll(
      async () => {
        const r = await rpc!.call("OpenDevice", { platform: "ios", id: SIM().udid, chatKey: draftKey });
        owner = !r.ok && r.tag === "DeviceInUse" ? String(r.error?.["chatKey"] ?? "") : `answer: ${r.ok ? "ok" : r.tag}`;
        return owner !== "" && owner !== draftKey && !owner.startsWith("answer:") && !owner.startsWith("draft:");
      },
      { timeout: 30_000, intervals: [500] },
    )
    .toBe(true);
  // The same tab, still live on the same session, its stream flowing.
  await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  expect(await tabRoot().getAttribute("data-tab-id")).toBe(tabId);
  expect(await P().getByTestId("device-view").getAttribute("data-session-id")).toBe(session);
  const before = framesOnSockets();
  await animate(2_000);
  expect(framesOnSockets() - before, "the moved session streams").toBeGreaterThan(0);
  evidence("device-draft-to-thread", { draftKey, owner, session, sameTab: true });
});

test("device-shutdown-mid-stream", async () => {
  test.setTimeout(TEST_MS);
  // Review Focus 3: the device shut down from Terminal while it streams.
  await openChat(CHAT_ONE);
  await liveIn(CHAT_ONE);
  await animate(1_000);
  const errorsBefore = consoleErrors.length;
  const t0 = Date.now();
  simctl("shutdown", SIM().udid);
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: 60_000 });
  const backInMs = Date.now() - t0;
  // The picker lists the device again, shut down; no helper is left for it; no socket open.
  const row = P().locator(`[data-testid="device-row"][data-id="${SIM().udid}"]`);
  await expect(row).toHaveAttribute("data-state", "shutdown", { timeout: UI_MS });
  await until(() => helpersFor(SIM().udid).length === 0, 15_000, "the helper to end");
  await until(() => liveSockets().length === 0, UI_MS, "the device socket to close");
  await sleep(2_000);
  const errors = consoleErrors.slice(errorsBefore);
  expect(errors, "console errors after the shutdown").toEqual([]);
  await P().screenshot({ path: join(artifactDir, "device-shutdown-mid-stream.png") });
  evidence("device-shutdown-mid-stream", { backInMs, errors, helpers: helpersFor(SIM().udid).length });
  expectOwnerSimsUntouched();
});

test("device-tab-android", async () => {
  test.setTimeout(ANDROID_TEST_MS);
  await expect(tabRoot()).toHaveAttribute("data-state", "picker");
  const row = P().locator(`[data-testid="device-row"][data-id="${AVD}"]`);
  await expect(row).toHaveAttribute("data-platform", "android");
  // A boot shows its progress and can be cancelled.
  await row.click();
  await expect(tabRoot()).toHaveAttribute("data-state", "opening", { timeout: UI_MS });
  await expect(P().getByTestId("device-booting")).toContainText(BOOTING);
  await expect(P().getByTestId("device-booting")).toContainText(/\d+ s/, { timeout: 10_000 });
  await P().screenshot({ path: join(artifactDir, "device-tab-android--booting.png") });
  await P().getByTestId("device-cancel").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: 60_000 });
  await expect(row).toHaveAttribute("data-state", "stopped", { timeout: 60_000 });
  const emulatorsAfterCancel = procsWith(`-avd ${AVD}`).filter((p) => /qemu-system/.test(p.command)).length;
  await until(() => procsWith(`-avd ${AVD}`).filter((p) => /qemu-system/.test(p.command)).length === 0, 60_000, "the cancelled emulator to end");

  // Open for real: PNG pictures drawn at the panel's size.
  await row.click();
  const deadline = Date.now() + OPEN_ANDROID_MS;
  for (;;) {
    const state = await tabRoot().getAttribute("data-state");
    if (state === "live") break;
    if (state !== "opening") throw new Error(`the tab went ${state} instead of live`);
    if (Date.now() > deadline) throw new Error("no live Android picture in time");
    await sleep(1_000);
  }
  const view = P().getByTestId("device-view");
  await expect(view).toHaveAttribute("data-platform", "android");
  // Task 4: Rotate is back on Android (the server confirms the turn; device-input-mapping-android).
  await expect(P().getByTestId("device-rotate")).toHaveCount(1);
  // A just-booted emulator draws black for a while before its launcher.
  let launcher: CanvasFacts | null = null;
  await expect.poll(async () => (launcher = await canvasFacts()).stddev, { timeout: 180_000, intervals: [1_000] }).toBeGreaterThan(MIN_STDDEV);
  await sleep(3_000);
  launcher = await canvasFacts();
  const launcherPng = await canvasPng("device-tab-android--launcher");
  // A drag up on the canvas opens the app drawer.
  const box = (await canvas().boundingBox())!;
  const x = box.x + box.width / 2;
  // A launcher that has only just drawn can miss the first swipe: up to three, each judged.
  let drawer: CanvasFacts | null = null;
  let swipes = 0;
  for (; swipes < 3; swipes += 1) {
    await P().mouse.move(x, box.y + box.height * 0.8);
    await P().mouse.down();
    for (let i = 1; i <= 10; i += 1) {
      await P().mouse.move(x, box.y + box.height * (0.8 - i * 0.05));
      await sleep(16);
    }
    await P().mouse.up();
    const by = Date.now() + 10_000;
    while (Date.now() < by && changeShare(launcher!, (drawer = await canvasFacts())) <= MIN_CHANGE) await sleep(500);
    if (changeShare(launcher!, drawer!) > MIN_CHANGE) break;
  }
  expect(changeShare(launcher!, drawer!), `a drag opens the drawer (swipes: ${swipes + 1})`).toBeGreaterThan(MIN_CHANGE);
  const drawerPng = await canvasPng("device-tab-android--drawer");
  // The Android row (its buttons are judged in device-android-buttons, after the kill test).
  const names = await P().getByTestId("device-button").evaluateAll((els) => els.map((e) => e.getAttribute("data-name")));
  expect(names.sort()).toEqual(["back", "home", "overview", "power"]);
  // Review M1: a maximised column asks the stream at its new width (a new socket, a larger w).
  const widthOf = (url: string): number => Number(new URL(url).searchParams.get("w"));
  const narrow = widthOf(liveSockets().at(-1)!.url);
  await P().getByTestId("side-panel-maximise").click();
  await settled(P());
  await until(() => liveSockets().length === 1 && widthOf(liveSockets()[0]!.url) > narrow, UI_MS, "a stream at the wider width");
  const wide = widthOf(liveSockets()[0]!.url);
  await expect.poll(async () => (await canvasFacts()).width, { timeout: UI_MS }).toBeGreaterThan(narrow);
  await P().getByTestId("side-panel-maximise").click();
  await settled(P());
  await until(() => liveSockets().length === 1 && widthOf(liveSockets()[0]!.url) === narrow, UI_MS, "the stream back at the column's width");
  evidence("device-tab-android", {
    swipes: swipes + 1,
    emulatorsAfterCancel,
    canvas: { width: launcher!.width, height: launcher!.height },
    launcherStats: { mean: launcher!.mean, stddev: launcher!.stddev },
    drawerChange: changeShare(launcher!, drawer!),
    names,
    widths: { narrow, wide },
    frames: await framesDrawn(),
    pngs: [launcherPng, drawerPng],
  });
});

test("device-input-mapping-android", async () => {
  test.setTimeout(ANDROID_TEST_MS);
  // Task 4: Android rotated from the tab. The emulator's picture comes turned (the server sends
  // the orientation once the emulator reports it), touches stay portrait pixels: a click on what
  // the canvas shows must land there in every orientation of the Rotate cycle. The target is
  // the typing app's target (installed and found by the spec's own adb, scoped to this fixture's
  // serial): each click must raise its count in the mirror line.
  await expect(P().getByTestId("device-view")).toHaveAttribute("data-platform", "android");
  const list = await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
  const port = list.android.find((d) => d.avd === AVD)?.port;
  expect(port, "the fixture emulator's console port").toBeDefined();
  const serial = `127.0.0.1:${port! + 1}`;
  const adb = await FixtureAdb.start(appKeyHome(app!.dataDir));
  const results: { orientation: string; turns: string | null; share: { u: number; v: number }; opened: boolean }[] = [];
  try {
    await adb.connect(serial);
    const size = /(\d+)x(\d+)/.exec((await adb.shell(serial, "wm", "size")))!;
    const natural = { width: Number(size[1]), height: Number(size[2]) };
    const ANDROID_TURNS: Record<string, number> = { portrait: 0, "landscape-left": 1, "landscape-right": 3 };
    await adb.install(serial, buildTypingApk());
    await adb.shell(serial, "am", "start", "-W", "-S", "-n", TYPING_ACTIVITY, "--es", "mode", "target");
    for (const orientation of ["portrait", "landscape-left", "landscape-right"] as const) {
      if (orientation !== "portrait") {
        await P().getByTestId("device-rotate").click();
        await expect(P().getByTestId("device-view")).toHaveAttribute("data-orientation", orientation, { timeout: UI_MS });
      }
      // The typing app's target (fix round 3: Settings' collapsing header and search view moved
      // and closed on their own): a small square off the centre; its clicks show in the mirror.
      await sleep(2_000);
      const clicksNow = (xml: string): number => Number(/text="field=[^"]*\|clicks=(\d+)"/.exec(xml)?.[1] ?? "-1");
      let share: { u: number; v: number } | null = null;
      let lastDump = "";
      const by = Date.now() + 30_000;
      while (share === null && Date.now() < by) {
        lastDump = await adb.shell(serial, "uiautomator", "dump", "/dev/tty");
        share = nodeShare(lastDump, /content-desc="aftermath_target"/, natural, ANDROID_TURNS[orientation]!);
        if (share === null) await sleep(1_000);
      }
      if (share === null) {
        mkdirSync(artifactDir, { recursive: true });
        writeFileSync(join(artifactDir, `device-input-mapping-android--${orientation}-dump.txt`), `${(await adb.shell(serial, "wm", "size"))}\n${lastDump}`);
        await canvasPng(`device-input-mapping-android--${orientation}-no-target`);
      }
      expect(share, `${orientation}: the typing app's target`).not.toBeNull();
      const before = clicksNow(lastDump);
      expect(before, "the mirror shows the click count").toBeGreaterThanOrEqual(0);
      // The canvas shows the picture as it comes: a share of the canvas is a share of the picture.
      const box = (await canvas().boundingBox())!;
      await P().mouse.move(box.x + share!.u * box.width, box.y + share!.v * box.height);
      await P().mouse.down();
      await sleep(TAP_HOLD_MS);
      await P().mouse.up();
      let after = before;
      const seen: string[] = [];
      const openBy = Date.now() + 15_000;
      while (after === before && Date.now() < openBy) {
        await sleep(1_000);
        const dump = await adb.shell(serial, "uiautomator", "dump", "/dev/tty").catch((e: unknown) => `error: ${String(e)}`);
        seen.push(`${dump.length} bytes; clicks ${clicksNow(dump)}`);
        after = clicksNow(dump);
      }
      const opened = after === before + 1;
      await canvasPng(`device-input-mapping-android--${orientation}`);
      if (!opened) writeFileSync(join(artifactDir, `device-input-mapping-android--${orientation}-after-click.txt`), `${JSON.stringify({ share, box, before, seen }, null, 2)}\n`);
      results.push({ orientation, turns: await P().getByTestId("device-view").getAttribute("data-turns"), share: share!, opened });
      expect(opened, `${orientation}: the click landed on the target (clicks ${before} → ${after})`).toBe(true);
    }
    await adb.shell(serial, "input", "keyevent", "KEYCODE_HOME");
    // Back to portrait for the next tests.
    await P().getByTestId("device-rotate").click();
    await expect(P().getByTestId("device-view")).toHaveAttribute("data-orientation", "portrait", { timeout: UI_MS });
  } finally {
    adb.stop();
  }
  evidence("device-input-mapping-android", { serial, results });
});

test("device-emulator-killed", async () => {
  test.setTimeout(ANDROID_TEST_MS);
  // The fixture emulator dies under the open tab (SIGKILL): the server ends the socket
  // `device-gone`, the capability is dead (404), the tab is back at the picker, no console errors.
  await expect(tabRoot()).toHaveAttribute("data-state", "live");
  await expect(P().getByTestId("device-view")).toHaveAttribute("data-platform", "android");
  const socket = liveSockets().at(-1);
  expect(socket, "an open device socket").toBeDefined();
  const streamPath = new URL(socket!.url);
  const before = socket!.frames;
  await until(() => socket!.frames > before, 30_000, "pictures before the kill");

  // Only the fixture's emulator: its unique AVD name, started by this app (a descendant of its
  // main process), with the fixture's private AVD home in its environment. Anything else is refused.
  const appPid = app!.app.process().pid!;
  const ours = new Set(descendantsOf(appPid, psAll()).map((r) => r.pid));
  const emulators = procsWith(`-avd ${AVD}`).filter((p) => /qemu-system/.test(p.command));
  expect(emulators, "exactly one fixture emulator").toHaveLength(1);
  const emu = emulators[0]!;
  expect(ours.has(emu.pid), "the fixture emulator is the app's own").toBe(true);
  const env = execFileSync("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(emu.pid)], { encoding: "utf8" });
  const avdHome = avdEnv(avds!.dir).ANDROID_AVD_HOME!;
  expect(env.includes(`ANDROID_AVD_HOME=${avdHome}`), "the emulator runs on the private AVD home").toBe(true);

  const errorsBefore = consoleErrors.length;
  process.kill(emu.pid, "SIGKILL");
  const t0 = Date.now();
  await until(() => socket!.controls.some((c) => c.type === "ended"), 60_000, "the socket's ended message");
  const ended = socket!.controls.find((c) => c.type === "ended")!;
  expect(ended).toEqual({ type: "ended", reason: "device-gone" });
  await until(() => socket!.closed, UI_MS, "the socket to close");
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  const backInMs = Date.now() - t0;

  // The capability is dead: the same stream URL now answers 404 before any upgrade.
  const again = await DeviceStream.open(rpc!.serverUrl, `${streamPath.pathname}${streamPath.search}`);
  const status = again.status;
  again.close();
  expect(status).toBe(404);

  await until(() => liveSockets().length === 0, UI_MS, "no device socket open");
  await sleep(2_000);
  const errors = consoleErrors.slice(errorsBefore);
  expect(errors, "console errors after the kill").toEqual([]);
  await P().screenshot({ path: join(artifactDir, "device-emulator-killed.png") });
  evidence("device-emulator-killed", { ended, backInMs, capabilityStatus: status, errors, notice: await P().getByTestId("device-notice").textContent().catch(() => null) });
});

test("device-android-buttons", async () => {
  test.setTimeout(ANDROID_TEST_MS);
  // Home and Back on both fixture AVDs (without a keyboard the server sends them as navigation
  // gestures, with one as keys); Overview and Power on the one with a keyboard (the emulator drops
  // key events on an AVD without a key input device, so the server logs them as unavailable there).
  const moved = async (from: CanvasFacts, ms: number): Promise<number> => {
    const by = Date.now() + ms;
    for (;;) {
      const change = changeShare(from, await canvasFacts());
      if (change > MIN_CHANGE || Date.now() > by) return change;
      await sleep(500);
    }
  };
  const results: Record<string, number> = {};
  for (const avd of [AVD, AVD_K]) {
    const tag = avd === AVD ? "no-keyboard" : "keyboard";
    await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
    await P().locator(`[data-testid="device-row"][data-id="${avd}"]`).click();
    await expect(tabRoot()).toHaveAttribute("data-state", "live", { timeout: OPEN_ANDROID_MS });
    let launcher: CanvasFacts | null = null;
    await expect.poll(async () => (launcher = await canvasFacts()).stddev, { timeout: 180_000, intervals: [1_000] }).toBeGreaterThan(MIN_STDDEV);
    // The reference is the settled home screen: a just-booted launcher still draws (run taball:
    // the first picture differed from the settled one enough to pass for an open drawer, so no
    // drawer was opened and Home had nothing to close).
    await P().locator('[data-testid="device-button"][data-name="home"]').click();
    await sleep(3_000);
    let previous = await canvasFacts();
    for (let i = 0; i < 10; i += 1) {
      await sleep(1_000);
      launcher = await canvasFacts();
      if (changeShare(previous, launcher) < MIN_CHANGE / 4) break;
      previous = launcher;
    }
    const box = (await canvas().boundingBox())!;
    const x = box.x + box.width / 2;
    const openDrawer = async (): Promise<CanvasFacts> => {
      const from = await canvasFacts();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        results[`${tag}-swipes`] = (results[`${tag}-swipes`] ?? 0) + 1;
        await P().mouse.move(x, box.y + box.height * 0.8);
        await P().mouse.down();
        for (let i = 1; i <= 10; i += 1) {
          await P().mouse.move(x, box.y + box.height * (0.8 - i * 0.05));
          await sleep(16);
        }
        await P().mouse.up();
        if ((await moved(from, 10_000)) > MIN_CHANGE) break;
      }
      expect(changeShare(from, await canvasFacts()), "a drag opens the drawer").toBeGreaterThan(MIN_CHANGE);
      await sleep(2_000);
      return canvasFacts();
    };
    for (const name of ["home", "back"] as const) {
      // A drawer a failed button left open is used as it is.
      const now = await canvasFacts();
      const drawer = changeShare(launcher!, now) < MIN_CHANGE ? await openDrawer() : now;
      await P().locator(`[data-testid="device-button"][data-name="${name}"]`).click();
      results[`${tag}-${name}`] = await moved(drawer, 20_000);
      await canvasPng(`device-android-buttons--${tag}-${name}`);
      await sleep(1_500);
    }
    if (avd === AVD_K) {
      // Overview: the launcher gives way to the recents screen; Home again.
      const home = await canvasFacts();
      await P().locator('[data-testid="device-button"][data-name="overview"]').click();
      results[`${tag}-overview`] = await moved(home, 20_000);
      await canvasPng(`device-android-buttons--${tag}-overview`);
      await P().locator('[data-testid="device-button"][data-name="home"]').click();
      await sleep(2_000);
      // Power: the screen goes dark; again: it wakes.
      const lit = await canvasFacts();
      await P().locator('[data-testid="device-button"][data-name="power"]').click();
      let dark: CanvasFacts = lit;
      const darkBy = Date.now() + 20_000;
      while (Date.now() < darkBy && (dark = await canvasFacts()).mean >= lit.mean * LOCKED_SHARE) await sleep(500);
      results[`${tag}-power-mean-share`] = dark.mean / Math.max(1, lit.mean);
      await canvasPng(`device-android-buttons--${tag}-power`);
      await P().locator('[data-testid="device-button"][data-name="power"]').click();
      results[`${tag}-power-wake`] = await moved(dark, 20_000);
    }
    // Done with this AVD: its session ends, the picker shows.
    await P().getByTestId("device-close").click();
  }
  evidence("device-android-buttons", { results });
  for (const tag of ["no-keyboard", "keyboard"]) {
    expect(results[`${tag}-home`], `${tag}: Home closes the drawer`).toBeGreaterThan(MIN_CHANGE);
    expect(results[`${tag}-back`], `${tag}: Back closes the drawer`).toBeGreaterThan(MIN_CHANGE);
  }
  expect(results["keyboard-overview"], "Overview shows the recents").toBeGreaterThan(MIN_CHANGE);
  expect(results["keyboard-power-mean-share"], "Power darkens the screen").toBeLessThan(LOCKED_SHARE);
  expect(results["keyboard-power-wake"], "Power wakes it").toBeGreaterThan(MIN_CHANGE);
});
