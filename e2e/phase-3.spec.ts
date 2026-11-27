import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import {
  FAKE_PNG_TEXT,
  attachmentFiles,
  attachmentRows,
  capUrlOf,
  dropFiles,
  fetchFiles,
  httpOrigin,
  media,
  pasteFiles,
  seedMediaRepo,
  sha12,
} from "./helpers/media";
import { rawRpc, rpcSession, threadFacts, type RpcDetailedExit } from "./helpers/observe";
import { addProject, launchChat, makeGitRepo, realPath, send, serverPid } from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("phase-3");

const UI_TIMEOUT_MS = 10_000;
const MEDIA_TIMEOUT_MS = 10_000;
const RESTART_TEST_TIMEOUT_MS = 90_000;
const RECONNECT_TIMEOUT_MS = 20_000;
const REGRANT_TIMEOUT_MS = 10_000;
const DISCARD_TIMEOUT_MS = 2_000;
/** Time for any late grant or request to land before asserting that none did. */
const SETTLE_MS = 1_500;
const IMAGE_MAX_BYTES = 3_932_160;
const BIG_PNG_ZEROS = 4_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VIDEO_WIDTH = 160;
const HAVE_METADATA = 1;
const PENDING_AGE_MS = 25 * 60 * 60 * 1000;
const RANGE_HEAD_BYTES = 100;
const RANGE_TAIL_BYTES = 10;
const MAX_ATTACHMENTS = 10;
const HTTP = { ok: 200, partial: 206, unauthorized: 401, notFound: 404, method: 405, range: 416 } as const;

const COPY_IMAGE_TOO_LARGE = "Too large — images up to 3.75 MB";
const COPY_UNSUPPORTED = "Not a supported image or video (PNG, JPEG, GIF, WebP, MP4, WebM)";
/** Streamdown (rehype-harden) replaces a `file:` image with this text; no element, no src. */
const STREAMDOWN_BLOCKED_FILE_URL = "[Image blocked: file url]";
const DENIED_SETTLE_MS = 3_000;
const GC_LOG = "[server] collected 2 attachment file(s)";
const CSP_ERROR = /Content Security Policy/i;
const EXPECTED_CSP = {
  "img-src": "'self' data: blob: http://127.0.0.1:*",
  "media-src": "'self' blob: http://127.0.0.1:*",
  "connect-src": "ws://127.0.0.1:*",
};

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
  }
});
test.afterAll(() => writeReport());

async function chat(opts: { dataDir?: string } = {}): Promise<Launched> {
  const launched = await launchChat(opts);
  apps.push(launched);
  return launched;
}

function repo(): string {
  const path = makeGitRepo();
  tempDirs.push(dirname(path));
  return path;
}

function sharedDataDir(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

async function chatWithProject(
  opts: { dataDir?: string } = {},
): Promise<{ launched: Launched; page: Page; repo: string }> {
  const launched = await chat(opts);
  const path = repo();
  await addProject(launched, path);
  return { launched, page: launched.page, repo: path };
}

const lastTurn = (page: Page) => page.locator("[data-turn-state]").last();
const assistant = (page: Page) => page.getByTestId("message-assistant").last();
const chips = (page: Page) => page.getByTestId("attachment-chip");
const readyChips = (page: Page) => page.locator('[data-testid="attachment-chip"][data-state="ready"]');
const agentMedia = (page: Page) => page.getByTestId("agent-media");

async function completed(page: Page): Promise<void> {
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("turn-running")).toHaveCount(0);
}

const threadId = async (page: Page): Promise<string> => {
  const id = await page.getByTestId("thread-row").first().getAttribute("data-thread-id");
  expect(id).toBeTruthy();
  return id!;
};

const tokenOf = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);

const receivedLine = (name: string, mime: string, path: string): string =>
  `${name} ${mime} ${statSync(path).size}B sha256:${sha12(path)}`;

async function attach(page: Page, files: { path?: string; name?: string; bytes?: Buffer; mime: string }[]) {
  await page.getByTestId("attach-input").setInputFiles(
    files.map((f) => ({
      name: f.name ?? f.path!.split("/").at(-1)!,
      mimeType: f.mime,
      buffer: f.bytes ?? readFileSync(f.path!),
    })),
  );
}

/** Polls until the image decoded. */
async function imageLoaded(locator: Locator): Promise<void> {
  await expect
    .poll(() => locator.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: MEDIA_TIMEOUT_MS })
    .toBeGreaterThan(0);
}

async function videoLoaded(locator: Locator): Promise<void> {
  await expect
    .poll(() => locator.evaluate((el) => (el as HTMLVideoElement).readyState), { timeout: MEDIA_TIMEOUT_MS })
    .toBeGreaterThanOrEqual(HAVE_METADATA);
}

/** Begin → one Append → Commit over one raw RPC socket, as a client that lies would. */
async function rawUpload(
  page: Page,
  bytes: Buffer,
  declared: { name: string; mime: string },
): Promise<{ stage: string; exit: RpcDetailedExit }> {
  const rpc = await rpcSession(page);
  try {
    const begin = await rpc.call("BeginAttachment", { ...declared, size: bytes.length });
    if (!begin.ok) return { stage: "begin", exit: begin };
    const { attachmentId } = begin.value as { attachmentId: string };
    const append = await rpc.call("AppendAttachmentChunk", {
      attachmentId,
      offset: 0,
      bytes: bytes.toString("base64"),
    });
    if (!append.ok) return { stage: "append", exit: append };
    return { stage: "commit", exit: await rpc.call("CommitAttachment", { attachmentId }) };
  } finally {
    rpc.close();
  }
}

const reasonOf = (exit: RpcDetailedExit): string | undefined =>
  exit.ok ? undefined : (exit.error?.reason as string | undefined);

/** Sends `media-paths` in a seeded repo and waits until all four agent media loaded. */
async function mediaPathsRendered(
  beforeSend: (page: Page) => void = () => undefined,
): Promise<{ launched: Launched; page: Page; repo: string }> {
  const ctx = await chatWithProject();
  seedMediaRepo(ctx.repo);
  beforeSend(ctx.page);
  await send(ctx.page, "media-paths");
  await completed(ctx.page);
  await expect(agentMedia(ctx.page)).toHaveCount(4, { timeout: MEDIA_TIMEOUT_MS });
  for (const img of await agentMedia(ctx.page).and(ctx.page.locator('[data-kind="image"]')).all()) {
    await imageLoaded(img);
  }
  for (const video of await agentMedia(ctx.page).and(ctx.page.locator('[data-kind="video"]')).all()) {
    await videoLoaded(video);
  }
  return ctx;
}

const byPath = (page: Page, suffix: string) => page.locator(`[data-testid="agent-media"][data-path$="${suffix}"]`);

test("csp-media-sources", async () => {
  const { page } = await chat();
  const content = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  expect(content).toBeTruthy();
  const directives = new Map(
    content!
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...values] = d.split(/\s+/);
        return [name!, values.join(" ")] as const;
      }),
  );
  for (const [name, value] of Object.entries(EXPECTED_CSP)) expect(directives.get(name)).toBe(value);
  for (const [name, value] of directives) {
    expect(value, name).not.toContain("https:");
    for (const host of value.match(/[a-z]+:\/\/[^\s;]+/g) ?? []) {
      expect(new URL(host.replace(":*", "")).hostname, name).toBe("127.0.0.1");
    }
  }
  evidence("csp-media-sources", {
    "img-src": directives.get("img-src"),
    "media-src": directives.get("media-src"),
    "connect-src": directives.get("connect-src"),
  });
  await screenshot(page, "csp-media-sources");
});

test("attach-button-image", async () => {
  const { page } = await chatWithProject();
  const red = media("red.png");
  await attach(page, [{ path: red, mime: "image/png" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("");
  await expect(page.getByTestId("composer-send")).toBeEnabled();
  await screenshot(page, "attach-button-image", "chip-ready");

  await send(page, "see-attachments");
  await expect(assistant(page)).toHaveText(`Received ${receivedLine("red.png", "image/png", red)}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  const img = page.locator('[data-testid="message-attachment"][data-kind="image"]');
  await expect(img).toHaveCount(1);
  await imageLoaded(img);
  await screenshot(page, "attach-button-image", "sent");

  const src = new URL(await img.evaluate((el) => (el as HTMLImageElement).currentSrc));
  const token = await tokenOf(page);
  const origin = await httpOrigin(page);
  const html = await page.evaluate(() => document.documentElement.outerHTML);
  const port = new URL(origin).port;
  expect(src.origin).toBe(`http://127.0.0.1:${port}`);
  expect(src.searchParams.has("cap")).toBe(true);
  expect(src.searchParams.has("token")).toBe(false);
  expect(src.toString()).not.toContain(token);
  const tokenInDom = html.includes(token);
  expect(tokenInDom).toBe(false);
  evidence("attach-button-image", {
    mime: "image/png",
    size: statSync(red).size,
    sha12: sha12(red),
    srcOrigin: src.origin,
    hasCap: src.searchParams.has("cap"),
    hasToken: src.searchParams.has("token"),
    tokenInDom,
  });
  await screenshot(page, "attach-button-image", "src-checked");
});

test("drop-image-and-video", async () => {
  const { page } = await chatWithProject();
  await page.evaluate(() => {
    const w = window as unknown as { cspViolations: string[] };
    w.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => w.cspViolations.push(e.violatedDirective));
  });
  const consoleCsp: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && CSP_ERROR.test(m.text())) consoleCsp.push(m.type());
  });
  const photo = media("photo.jpg");
  const clip = media("clip.webm");
  await dropFiles(page, "composer", [
    { path: photo, mime: "image/jpeg" },
    { path: clip, mime: "video/webm" },
  ]);
  await expect(readyChips(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(chips(page)).toHaveCount(2);
  await screenshot(page, "drop-image-and-video", "chips-ready");

  await send(page, "see-attachments");
  await expect(assistant(page)).toHaveText(
    `Received ${receivedLine("photo.jpg", "image/jpeg", photo)}; ${receivedLine("clip.webm", "video/webm", clip)}.`,
    { timeout: UI_TIMEOUT_MS },
  );
  await completed(page);
  const img = page.locator('[data-testid="message-attachment"][data-kind="image"]');
  const video = page.locator('[data-testid="message-attachment"][data-kind="video"]');
  await expect(img).toHaveCount(1);
  await expect(video).toHaveCount(1);
  await imageLoaded(img);
  await videoLoaded(video);
  expect(await video.evaluate((el) => (el as HTMLVideoElement).videoWidth)).toBe(VIDEO_WIDTH);
  await page.waitForTimeout(SETTLE_MS);
  const violations = await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
  expect(violations).toEqual([]);
  expect(consoleCsp).toEqual([]);
  await screenshot(page, "drop-image-and-video", "sent");
});

test("paste-image", async () => {
  const { page } = await chatWithProject();
  await pasteFiles(page, "composer-input", [{ path: media("red.png"), mime: "image/png" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("");
  await screenshot(page, "paste-image", "chip-ready");
  await send(page, "echo pasted");
  await expect(assistant(page)).toHaveText("You said: echo pasted", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("message-attachment")).toHaveCount(1);
  await imageLoaded(page.getByTestId("message-attachment"));
  await screenshot(page, "paste-image", "sent");
});

test("attachment-rejected-too-large", async () => {
  const { launched, page } = await chatWithProject();
  const big = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(BIG_PNG_ZEROS)]);
  await attach(page, [{ name: "big.png", bytes: big, mime: "image/png" }]);
  const chip = chips(page);
  await expect(chip).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await expect(chip.getByTestId("attachment-error")).toHaveText(COPY_IMAGE_TOO_LARGE);
  await page.getByTestId("composer-input").fill("echo ok");
  await expect(page.getByTestId("composer-send")).toBeDisabled();
  await screenshot(page, "attachment-rejected-too-large", "error-chip");
  await chip.getByTestId("attachment-remove").click();
  await expect(chips(page)).toHaveCount(0);
  await expect(page.getByTestId("composer-input")).toHaveValue("echo ok");
  await page.getByTestId("composer-send").click();
  await expect(assistant(page)).toHaveText("You said: echo ok", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  expect(attachmentFiles(launched.dataDir)).toEqual([]);
  await screenshot(page, "attachment-rejected-too-large", "sent-without");
});

test("attachment-rejected-spoofed-type", async () => {
  const { launched, page } = await chatWithProject();
  await attach(page, [{ name: "fake.png", bytes: Buffer.from(FAKE_PNG_TEXT), mime: "image/png" }]);
  const chip = chips(page);
  await expect(chip).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await expect(chip.getByTestId("attachment-error")).toHaveText(COPY_UNSUPPORTED);
  await expect.poll(() => attachmentFiles(launched.dataDir), { timeout: DISCARD_TIMEOUT_MS }).toEqual([]);
  expect(attachmentRows(launched.dataDir)).toEqual([]);
  await screenshot(page, "attachment-rejected-spoofed-type", "error-chip");
});

test("media-sniff-real-bytes", async () => {
  const { launched, page } = await chatWithProject();
  // Real container bytes for every sniffing decision; the declared mime is a lie where noted.
  const cases: { fixture: string; bytes: Buffer; name: string; declared: string; expect: string }[] = [
    { fixture: "red.png", bytes: readFileSync(media("red.png")), name: "red.png", declared: "image/png", expect: "image/png" },
    { fixture: "red.png", bytes: readFileSync(media("red.png")), name: "red.jpg", declared: "image/jpeg", expect: "image/png" },
    { fixture: "photo.jpg", bytes: readFileSync(media("photo.jpg")), name: "photo.jpg", declared: "image/jpeg", expect: "image/jpeg" },
    { fixture: "clip.mp4", bytes: readFileSync(media("clip.mp4")), name: "clip.mp4", declared: "video/mp4", expect: "video/mp4" },
    { fixture: "clip.webm", bytes: readFileSync(media("clip.webm")), name: "clip.webm", declared: "video/webm", expect: "video/webm" },
    { fixture: "clip.webm", bytes: readFileSync(media("clip.webm")), name: "clip.mp4", declared: "video/mp4", expect: "video/webm" },
    { fixture: "clip.mov", bytes: readFileSync(media("clip.mov")), name: "clip.mp4", declared: "video/mp4", expect: "commit:unsupported-type" },
    { fixture: "clip.mov", bytes: readFileSync(media("clip.mov")), name: "clip.mov", declared: "video/quicktime", expect: "begin:unsupported-type" },
    { fixture: "vector.svg", bytes: readFileSync(media("vector.svg")), name: "vector.png", declared: "image/png", expect: "commit:unsupported-type" },
    { fixture: "vector.svg", bytes: readFileSync(media("vector.svg")), name: "vector.svg", declared: "image/svg+xml", expect: "begin:unsupported-type" },
    { fixture: "fake.png (text)", bytes: Buffer.from(FAKE_PNG_TEXT), name: "fake.png", declared: "image/png", expect: "commit:unsupported-type" },
    { fixture: "clip.mp4", bytes: readFileSync(media("clip.mp4")), name: "clip.png", declared: "image/png", expect: "commit:type-mismatch" },
    { fixture: "red.png", bytes: readFileSync(media("red.png")), name: "red.mp4", declared: "video/mp4", expect: "commit:type-mismatch" },
  ];
  const results = [];
  for (const c of cases) {
    const { stage, exit } = await rawUpload(page, c.bytes, { name: c.name, mime: c.declared });
    const got = exit.ok ? (exit.value as { mime: string }).mime : `${stage}:${reasonOf(exit)}`;
    results.push({ fixture: c.fixture, sha12: sha12(c.bytes), name: c.name, declared: c.declared, result: got, tag: exit.ok ? "ok" : exit.tag });
  }
  evidence("media-sniff-real-bytes", results);
  for (const [i, c] of cases.entries()) expect(results[i]!.result, `${c.fixture} as ${c.declared}`).toBe(c.expect);
  // Every rejected upload left nothing behind; only the six accepted ones are stored.
  const files = attachmentFiles(launched.dataDir);
  expect(files.filter((f) => f.startsWith(".partial/"))).toEqual([]);
  expect(files).toHaveLength(cases.filter((c) => !c.expect.includes(":")).length);
  await screenshot(page, "media-sniff-real-bytes");
});

test("attachment-rpc-limits", async () => {
  const { launched, page } = await chatWithProject();
  await send(page, "echo setup");
  await completed(page);
  const id = await threadId(page);
  const red = readFileSync(media("red.png"));
  const pending = async (): Promise<string> => {
    const { exit } = await rawUpload(page, red, { name: "red.png", mime: "image/png" });
    expect(exit.ok).toBe(true);
    return (exit.value as { id: string }).id;
  };
  const rpc = await rpcSession(page);
  const calls: { call: string; tag: string; reason?: string }[] = [];
  const note = (call: string, exit: RpcDetailedExit) => {
    calls.push({ call, tag: exit.ok ? "Success" : exit.tag, reason: reasonOf(exit) });
    return exit;
  };

  note(
    "BeginAttachment size IMAGE_MAX_BYTES+1",
    await rpc.call("BeginAttachment", { name: "a.png", mime: "image/png", size: IMAGE_MAX_BYTES + 1 }),
  );

  const ten = await rpc.call("BeginAttachment", { name: "b.png", mime: "image/png", size: 10 });
  expect(ten.ok).toBe(true);
  const overrunId = (ten.value as { attachmentId: string }).attachmentId;
  note(
    "AppendAttachmentChunk 20 bytes into a 10-byte upload",
    await rpc.call("AppendAttachmentChunk", {
      attachmentId: overrunId,
      offset: 0,
      bytes: Buffer.alloc(20).toString("base64"),
    }),
  );

  const short = await rpc.call("BeginAttachment", { name: "c.png", mime: "image/png", size: 10 });
  expect(short.ok).toBe(true);
  const shortId = (short.value as { attachmentId: string }).attachmentId;
  const five = await rpc.call("AppendAttachmentChunk", {
    attachmentId: shortId,
    offset: 0,
    bytes: PNG_SIGNATURE.subarray(0, 5).toString("base64"),
  });
  expect(five.ok).toBe(true);
  note("CommitAttachment after 5 of 10 bytes", await rpc.call("CommitAttachment", { attachmentId: shortId }));

  const before = threadFacts(launched.dataDir, id).eventTypes["user-message"] ?? 0;
  note(
    "SendMessage unknown attachment id",
    await rpc.call("SendMessage", { threadId: id, text: "echo unknown", attachmentIds: ["no-such-attachment"] }),
  );
  const afterUnknown = threadFacts(launched.dataDir, id).eventTypes["user-message"] ?? 0;

  const eleven: string[] = [];
  for (let i = 0; i <= MAX_ATTACHMENTS; i++) eleven.push(await pending());
  note("SendMessage 11 pending ids", await rpc.call("SendMessage", { threadId: id, text: "echo eleven", attachmentIds: eleven }));
  const afterEleven = threadFacts(launched.dataDir, id).eventTypes["user-message"] ?? 0;

  const once = eleven[0]!;
  const bound = note("SendMessage one valid id", await rpc.call("SendMessage", { threadId: id, text: "echo bound", attachmentIds: [once] }));
  expect(bound.ok).toBe(true);
  await expect.poll(() => threadFacts(launched.dataDir, id).terminalsPerTurn, { timeout: UI_TIMEOUT_MS }).toEqual([1, 1]);
  note("SendMessage the already-bound id again", await rpc.call("SendMessage", { threadId: id, text: "echo again", attachmentIds: [once] }));
  const afterResend = threadFacts(launched.dataDir, id).eventTypes["user-message"] ?? 0;

  rpc.close();
  evidence("attachment-rpc-limits", calls);
  expect(calls.map((c) => c.tag)).toEqual([
    "AttachmentRejected",
    "AttachmentRejected",
    "AttachmentRejected",
    "AttachmentRejected",
    "AttachmentRejected",
    "Success",
    "AttachmentRejected",
  ]);
  expect(calls.map((c) => c.reason)).toEqual([
    "too-large",
    "too-large",
    "incomplete",
    "unknown",
    "too-many",
    undefined,
    "already-sent",
  ]);
  expect(afterUnknown).toBe(before);
  expect(afterEleven).toBe(before);
  expect(afterResend).toBe(before + 1);
  await expect(page.getByTestId("message-user")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "attachment-rpc-limits");
});

test("attachment-discard", async () => {
  const { launched, page } = await chatWithProject();
  await attach(page, [{ path: media("red.png"), mime: "image/png" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  expect(attachmentFiles(launched.dataDir)).toHaveLength(1);
  expect(attachmentRows(launched.dataDir)).toHaveLength(1);
  await screenshot(page, "attachment-discard", "attached");
  await page.getByTestId("attachment-remove").click();
  await expect(chips(page)).toHaveCount(0);
  await expect.poll(() => attachmentFiles(launched.dataDir), { timeout: DISCARD_TIMEOUT_MS }).toEqual([]);
  await expect.poll(() => attachmentRows(launched.dataDir), { timeout: DISCARD_TIMEOUT_MS }).toEqual([]);
  await screenshot(page, "attachment-discard", "removed");
});

type FilesResponseLog = { src: string; status: number; contentRange: string | null };

test("agent-media-paths", async () => {
  const responses: FilesResponseLog[] = [];
  const { page, repo: cwd } = await mediaPathsRendered((p) =>
    p.on("response", (r) => {
      if (new URL(r.url()).pathname === "/files") {
        responses.push({ src: r.url(), status: r.status(), contentRange: r.headers()["content-range"] ?? null });
      }
    }),
  );
  const expected = [
    { path: `${realPath(cwd)}/shots/screen.png`, kind: "image" },
    { path: "shots/photo.jpg", kind: "image" },
    { path: "shots/clip.webm", kind: "video" },
    { path: "shots/clip.mp4", kind: "video" },
  ];
  const rendered = await agentMedia(page).evaluateAll((els) =>
    els.map((el) => ({ path: el.getAttribute("data-path"), kind: el.getAttribute("data-kind") })),
  );
  expect(new Set(rendered.map((r) => r.path))).toEqual(new Set(expected.map((e) => e.path)));
  for (const e of expected) {
    const el = page.locator(`[data-testid="agent-media"][data-path="${e.path}"]`);
    await expect(el).toHaveAttribute("data-kind", e.kind);
    if (e.kind === "image") await imageLoaded(el);
    else await videoLoaded(el);
  }
  await screenshot(page, "agent-media-paths", "rendered");

  const videoStatuses = [];
  for (const name of ["clip.webm", "clip.mp4"]) {
    const src = await byPath(page, `shots/${name}`).evaluate((el) => (el as HTMLVideoElement).currentSrc);
    const hits = responses.filter((r) => r.src === src);
    expect(hits.length, name).toBeGreaterThan(0);
    expect(hits.some((h) => h.status === HTTP.partial && h.contentRange !== null), name).toBe(true);
    videoStatuses.push({
      path: `shots/${name}`,
      statuses: hits.map((h) => h.status),
      contentRangePresent: hits.map((h) => h.contentRange !== null),
    });
  }
  evidence("agent-media-paths", {
    media: expected.map((e) => ({
      path: e.path.startsWith("/") ? "{{cwd}}/shots/screen.png" : e.path,
      kind: e.kind,
      rendered: true,
    })),
    videoStatuses,
  });
  await screenshot(page, "agent-media-paths", "videos-ranged");
});

test("agent-media-denied", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  const origin = await httpOrigin(page);
  await send(page, "media-denied");
  await completed(page);
  const codePaths = [`${realPath(cwd)}/../outside.png`, "shots/escape.png", "shots/missing.png", "shots/fake.png"];
  // Refusal logs are rate-limited server-side, so they cannot count requests: give every
  // strip candidate time to be asked and refused, then assert nothing rendered.
  await page.waitForTimeout(DENIED_SETTLE_MS);
  await expect(agentMedia(page)).toHaveCount(0);
  const reply = assistant(page);
  await expect(reply.locator("img")).toHaveCount(0);
  await expect(reply.locator("video")).toHaveCount(0);
  const unavailable = reply.getByTestId("media-unavailable");
  await expect(unavailable).toHaveCount(2);
  const texts = (await unavailable.allTextContents()).map((t) => t.trim());
  expect(texts[0]).toContain("remote");
  expect(texts[0]).toContain("https://example.com/remote.png");
  expect(texts[1]).toContain("loopback");
  expect(texts[1]).toContain("http://127.0.0.1:9/probe.png");
  // Streamdown's own hardening drops the file: src before the component sees it: text only.
  const fileUrl = reply.getByText(STREAMDOWN_BLOCKED_FILE_URL);
  await expect(fileUrl).toBeVisible();
  texts.push(((await fileUrl.textContent()) ?? "").trim());
  expect(await reply.textContent()).not.toContain("file:");
  for (const p of codePaths) await expect(reply.locator("code", { hasText: p }).first()).toBeVisible();
  const fenced = reply.locator("pre");
  await expect(fenced).toContainText(`${realPath(cwd)}/shots/screen.png`);
  await screenshot(page, "agent-media-denied", "text-only");

  // The server's own verdict on each code-span path, straight over RPC.
  const id = await threadId(page);
  const verdicts = [];
  for (const p of codePaths) {
    const exit = await rpcSession(page).then(async (s) => { try { return await s.call("GrantMedia", { source: { kind: "path", threadId: id, path: p } }); } finally { s.close(); } });
    expect(exit.ok, p).toBe(false);
    verdicts.push({ path: p.replace(realPath(cwd), "{{cwd}}"), rendered: false, refusal: reasonOf(exit) ?? (exit.ok ? "" : exit.tag) });
  }
  expect(verdicts.map((v) => v.refusal)).toEqual(["outside-roots", "outside-roots", "not-found", "not-media"]);

  const offOrigin = requests.filter(
    (u) => u.includes("example.com") || u.includes("127.0.0.1:9/") || u.startsWith("file:///etc"),
  );
  const httpOffFiles = requests.filter((u) => u.startsWith("http") && !u.startsWith(`${origin}/files?cap=`));
  expect(offOrigin).toEqual([]);
  expect(httpOffFiles).toEqual([]);
  evidence("agent-media-denied", {
    codeSpans: verdicts,
    markdownImages: [
      { alt: "remote", src: "https://example.com/remote.png", rendered: false, shownAs: texts[0] },
      { alt: "loopback", src: "http://127.0.0.1:9/probe.png", rendered: false, shownAs: texts[1] },
      { alt: "file url", src: "file:///etc/hosts.png", rendered: false, shownAs: texts[2] },
    ],
    fencedPath: { path: "{{cwd}}/shots/screen.png", rendered: false },
    offOriginRequests: offOrigin.length + httpOffFiles.length,
  });
  await screenshot(page, "agent-media-denied", "requests-checked");
});

test("agent-media-fenced-nested", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  const filesRequests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/files?")) filesRequests.push(r.url());
  });
  await send(page, "media-fences");
  await completed(page);
  const control = byPath(page, "shots/photo.jpg");
  await expect(control).toHaveCount(1, { timeout: MEDIA_TIMEOUT_MS });
  await imageLoaded(control);
  await page.waitForTimeout(SETTLE_MS);
  const paths = await agentMedia(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-path")));
  expect(paths).toEqual(["shots/photo.jpg"]);
  expect(new Set(filesRequests).size).toBe(1);
  const reply = assistant(page);
  await expect(reply.locator("li pre")).toContainText("shots/screen.png");
  await expect(reply.locator("blockquote pre")).toContainText("shots/clip.mp4");
  await expect(reply.getByTestId("media-unavailable")).toHaveCount(0);
  evidence("agent-media-fenced-nested", {
    notDetected: [
      { where: "fence in list item", paths: ["shots/screen.png", "![listed](shots/clip.webm)"] },
      { where: "fence in blockquote", paths: ["shots/clip.mp4"] },
      { where: "tilde fence", paths: ["{{cwd}}/shots/screen.png"] },
      { where: "indented code", paths: ["shots/clip.webm"] },
    ],
    rendered: paths,
    distinctFilesRequests: new Set(filesRequests).size,
  });
  await screenshot(page, "agent-media-fenced-nested");
});

test("reasoning-media-text", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  const filesRequests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/files")) filesRequests.push(r.url());
  });
  await send(page, "media-reasoning");
  await completed(page);
  const reasoning = page.getByTestId("reasoning");
  if (!(await reasoning.getByText("reasoning shot").isVisible())) {
    await reasoning.locator("button").first().click();
  }
  // Both images, relative and absolute, are text: reasoning never resolves media.
  await expect(reasoning).toContainText("reasoning shot");
  await expect(reasoning).toContainText("reasoning abs");
  await expect(reasoning.getByTestId("media-unavailable").filter({ hasText: "reasoning abs" })).toHaveCount(1);
  await expect(reasoning.locator("code", { hasText: "shots/clip.mp4" })).toBeVisible();
  await page.waitForTimeout(SETTLE_MS);
  await expect(reasoning.locator("img")).toHaveCount(0);
  await expect(reasoning.locator("video")).toHaveCount(0);
  await expect(agentMedia(page)).toHaveCount(0);
  expect(filesRequests).toEqual([]);
  evidence("reasoning-media-text", {
    reasoningImages: [
      { src: "shots/screen.png", rendered: false },
      { src: "{{cwd}}/shots/photo.jpg", rendered: false },
    ],
    reasoningCodeSpan: { path: "shots/clip.mp4", rendered: false },
    filesRequests: filesRequests.length,
  });
  await screenshot(page, "reasoning-media-text");
});

test("agent-media-placeholder-smuggle", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  const origin = await httpOrigin(page);
  await send(page, "media-placeholder");
  await completed(page);
  // The renderer decodes the literal placeholder like its own; the server grant still refuses.
  await page.waitForTimeout(DENIED_SETTLE_MS);
  const reply = assistant(page);
  await expect(agentMedia(page)).toHaveCount(0);
  await expect(reply.locator("img")).toHaveCount(0);
  const shown = reply.getByTestId("media-unavailable");
  await expect(shown).toHaveCount(3);
  const texts = (await shown.allTextContents()).map((t) => t.trim());
  expect(texts[0]).toContain("smuggled outside");
  expect(texts[1]).toContain("smuggled escape");
  expect(texts[2]).toContain("smuggled etc");
  const placeholderRequests = requests.filter((u) => u.includes("aftermath.invalid"));
  const httpOffFiles = requests.filter((u) => u.startsWith("http") && !u.startsWith(`${origin}/files?cap=`));
  expect(placeholderRequests).toEqual([]);
  expect(httpOffFiles).toEqual([]);
  evidence("agent-media-placeholder-smuggle", {
    literalPlaceholders: [
      { p: "{{cwd}}/../outside.png", rendered: false },
      { p: "shots/escape.png", rendered: false },
      { p: "/etc/hosts.png", rendered: false },
    ],
    placeholderRequests: placeholderRequests.length,
    offOriginRequests: httpOffFiles.length,
  });
  await screenshot(page, "agent-media-placeholder-smuggle");
});

test("media-zoom", async () => {
  const { page, repo: cwd } = await mediaPathsRendered();
  const inline = page.locator(`[data-testid="agent-media"][data-path="${realPath(cwd)}/shots/screen.png"]`);
  const inlineWidth = (await inline.boundingBox())!.width;
  await inline.click();
  const zoom = page.getByTestId("media-zoom");
  await expect(zoom).toBeVisible();
  const zoomedImg = zoom.locator("img");
  await imageLoaded(zoomedImg);
  const zoomWidth = (await zoomedImg.boundingBox())!.width;
  expect(zoomWidth).toBeGreaterThan(inlineWidth);
  await screenshot(page, "media-zoom", "open");
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
  await screenshot(page, "media-zoom", "closed");
});

test("files-route-security", async () => {
  const { page, repo: cwd } = await mediaPathsRendered();
  const clip = join(cwd, "shots/clip.webm");
  const bytes = readFileSync(clip);
  const size = bytes.length;
  const capUrl = await capUrlOf(byPath(page, "shots/clip.webm"));
  const cap = new URL(capUrl, "http://x").searchParams.get("cap")!;
  const token = await tokenOf(page);

  const head = await fetchFiles(page, capUrl, { headers: { Range: `bytes=0-${RANGE_HEAD_BYTES - 1}` } });
  expect(head.status).toBe(HTTP.partial);
  expect(head.headers["content-range"]).toBe(`bytes 0-${RANGE_HEAD_BYTES - 1}/${size}`);
  expect(head.body.equals(bytes.subarray(0, RANGE_HEAD_BYTES))).toBe(true);
  expect(head.headers["x-content-type-options"]).toBe("nosniff");
  expect(head.headers["content-type"]).toBe("video/webm");
  expect(head.headers["cache-control"]).toBe("no-store");
  expect(head.headers["content-security-policy"]).toContain("sandbox");

  const tail = await fetchFiles(page, capUrl, { headers: { Range: `bytes=-${RANGE_TAIL_BYTES}` } });
  expect(tail.status).toBe(HTTP.partial);
  expect(tail.body.equals(bytes.subarray(size - RANGE_TAIL_BYTES))).toBe(true);

  const past = await fetchFiles(page, capUrl, { headers: { Range: `bytes=${size}-` } });
  expect(past.status).toBe(HTTP.range);
  expect(past.headers["content-range"]).toBe(`bytes */${size}`);

  const multi = await fetchFiles(page, capUrl, { headers: { Range: "bytes=0-1,5-6" } });
  expect(multi.status).toBe(HTTP.ok);
  expect(multi.body.length).toBe(size);
  expect(multi.body.equals(bytes)).toBe(true);

  const headReq = await fetchFiles(page, capUrl, { method: "HEAD" });
  expect(headReq.status).toBe(HTTP.ok);
  expect(headReq.body.length).toBe(0);

  const post = await fetchFiles(page, capUrl, { method: "POST" });
  expect(post.status).toBe(HTTP.method);

  const noCap = await fetchFiles(page, "/files");
  expect(noCap.status).toBe(HTTP.notFound);
  const flipped = cap.slice(0, -1) + (cap.endsWith("A") ? "B" : "A");
  const tampered = await fetchFiles(page, `/files?cap=${flipped}`);
  expect(tampered.status).toBe(HTTP.notFound);

  const specForm = await fetchFiles(
    page,
    `/files?path=${encodeURIComponent(join(cwd, "shots/screen.png"))}&token=${encodeURIComponent(token)}`,
  );
  expect(specForm.status).toBe(HTTP.notFound);
  expect(specForm.body.length).toBeLessThan(statSync(join(cwd, "shots/screen.png")).size);

  const trailing = await fetchFiles(page, `/files/?cap=${cap}`);
  expect(trailing.status).toBe(HTTP.unauthorized);

  evidence("files-route-security", {
    fileSize: size,
    rangeHead: { status: head.status, headerNames: Object.keys(head.headers).sort() },
    rangeSuffix: tail.status,
    rangePastEnd: past.status,
    multiRange: multi.status,
    head: headReq.status,
    post: post.status,
    noCap: noCap.status,
    tamperedCap: tampered.status,
    specPathTokenForm: specForm.status,
    trailingSlashPath: trailing.status,
    contentTypeOptions: head.headers["x-content-type-options"],
    contentType: head.headers["content-type"],
    cacheControl: head.headers["cache-control"],
    cspHasSandbox: (head.headers["content-security-policy"] ?? "").includes("sandbox"),
  });
  await screenshot(page, "files-route-security");
});

test("files-route-inode-binding", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  await send(page, "echo grants");
  await completed(page);
  const id = await threadId(page);
  const grant = async (path: string): Promise<string> => {
    const exit = await rawRpc(page, "GrantMedia", { source: { kind: "path", threadId: id, path } });
    expect(exit.ok, path).toBe(true);
    return (exit.value as { url: string }).url;
  };

  const screenUrl = await grant("shots/screen.png");
  const screenBefore = (await fetchFiles(page, screenUrl)).status;
  expect(screenBefore).toBe(HTTP.ok);
  rmSync(join(cwd, "shots/screen.png"));
  copyFileSync(media("photo.jpg"), join(cwd, "shots/screen.png"));
  const screenAfter = await fetchFiles(page, screenUrl);
  expect(screenAfter.status).toBe(HTTP.notFound);
  expect(screenAfter.body.includes(readFileSync(media("photo.jpg")).subarray(0, 16))).toBe(false);

  const clipUrl = await grant("shots/clip.mp4");
  const clipBefore = (await fetchFiles(page, clipUrl)).status;
  expect(clipBefore).toBe(HTTP.ok);
  const elsewhere = join(dirname(cwd), "elsewhere");
  mkdirSync(elsewhere);
  copyFileSync(media("clip.mp4"), join(elsewhere, "clip.mp4"));
  rmSync(join(cwd, "shots"), { recursive: true });
  symlinkSync(elsewhere, join(cwd, "shots"));
  const clipAfter = await fetchFiles(page, clipUrl);
  expect(clipAfter.status).toBe(HTTP.notFound);
  expect(clipAfter.body.length).toBeLessThan(statSync(media("clip.mp4")).size);

  evidence("files-route-inode-binding", {
    fileReplacedByNewInode: { before: screenBefore, after: screenAfter.status },
    dirSwappedForSymlinkOutside: { before: clipBefore, after: clipAfter.status },
  });
  await screenshot(page, "files-route-inode-binding");
});

test("attachments-survive-restart", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const first = await chatWithProject({ dataDir });
  const red = media("red.png");
  await attach(first.page, [{ path: red, mime: "image/png" }]);
  await expect(readyChips(first.page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await send(first.page, "see-attachments");
  await expect(assistant(first.page)).toHaveText(`Received ${receivedLine("red.png", "image/png", red)}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(first.page);
  const firstImg = first.page.getByTestId("message-attachment");
  await imageLoaded(firstImg);
  const oldCap = await capUrlOf(firstImg);
  await screenshot(first.page, "attachments-survive-restart", "before-close");
  await first.launched.app.close();

  const second = await chat({ dataDir });
  const { page } = second;
  await expect(page.getByTestId("thread-row")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId("thread-row").click();
  const img = page.getByTestId("message-attachment");
  await expect(img).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await imageLoaded(img);
  const newCap = await capUrlOf(img);
  expect(newCap).not.toBe(oldCap);
  await screenshot(page, "attachments-survive-restart", "after-relaunch");
});

test("media-after-server-respawn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { page } = await mediaPathsRendered();
  const images = agentMedia(page).and(page.locator('[data-kind="image"]'));
  await expect(images).toHaveCount(2);
  const before = await images.evaluateAll((els) => els.map((el) => (el as HTMLImageElement).currentSrc));
  const pid = await serverPid(page);
  await screenshot(page, "media-after-server-respawn", "before-kill");
  process.kill(pid);
  const banner = page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
  const regranted = async (): Promise<boolean> => {
    const now = await images.evaluateAll((els) =>
      els.map((el) => ({ src: (el as HTMLImageElement).currentSrc, w: (el as HTMLImageElement).naturalWidth })),
    );
    return now.length === before.length && now.every((n) => n.w > 0 && !before.includes(n.src));
  };
  await expect.poll(regranted, { timeout: REGRANT_TIMEOUT_MS }).toBe(true);
  // The old capabilities died with the old server.
  const oldStatus = (await fetchFiles(page, new URL(before[0]!).pathname + new URL(before[0]!).search)).status;
  expect(oldStatus).toBe(HTTP.notFound);
  await screenshot(page, "media-after-server-respawn", "regranted");
});

test("pending-attachments-gc", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const dataDir = sharedDataDir();
  const first = await chatWithProject({ dataDir });
  await attach(first.page, [{ path: media("red.png"), mime: "image/png" }]);
  await expect(readyChips(first.page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await screenshot(first.page, "pending-attachments-gc", "pending");
  await first.launched.app.close();
  const rows = attachmentRows(dataDir);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.threadId).toBeNull();
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.prepare("UPDATE attachments SET created_at = ? WHERE id = ?").run(
      new Date(Date.now() - PENDING_AGE_MS).toISOString(),
      rows[0]!.id,
    );
  } finally {
    db.close();
  }
  writeFileSync(join(dataDir, "attachments", "orphan.png"), readFileSync(media("red.png")));
  expect(attachmentFiles(dataDir)).toHaveLength(2);

  const second = await chat({ dataDir });
  await expect(second.page.getByTestId("project-row")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect.poll(() => second.output(), { timeout: UI_TIMEOUT_MS }).toContain(GC_LOG);
  expect(attachmentFiles(dataDir)).toEqual([]);
  expect(attachmentRows(dataDir)).toEqual([]);
  await screenshot(second.page, "pending-attachments-gc", "collected");
});
