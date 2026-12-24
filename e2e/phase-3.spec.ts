import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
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
import { openSteps } from "./helpers/steps";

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
/** Streamdown (rehype-harden) replaces a `file:` image with this text; no element, no src. */
const STREAMDOWN_BLOCKED_FILE_URL = "[Image blocked: file url]";
/** The renderer's internal harden placeholder: never shown, never requested. */
const PLACEHOLDER_HOST = "aftermath.invalid";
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
  // Attaching puts the file's tag in the text, at the caret.
  await expect(page.getByTestId("composer-input")).toHaveValue("[Image #1] ");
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

test("drop-overlay-covers-window", async () => {
  const { page } = await chatWithProject();
  const b64 = readFileSync(media("photo.jpg")).toString("base64");
  // Files dragged into the chat: the whole window blurs behind one drop target.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["x"], "probe.txt", { type: "text/plain" }));
    document.querySelector('[data-testid="composer"]')!.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  const overlay = page.getByTestId("chat-drop-overlay");
  await expect(overlay).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(overlay).toContainText("Drop to attach");
  const box = (await overlay.boundingBox())!;
  const viewport = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  expect(box.width, "the overlay spans the window").toBeGreaterThanOrEqual(viewport.width - 1);
  await screenshot(page, "drop-overlay-covers-window", "open");
  // A drop anywhere on it attaches the file to this chat's message and closes it.
  await page.evaluate((b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "photo.jpg", { type: "image/jpeg" }));
    document.querySelector('[data-testid="chat-drop-overlay"]')!.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, b64);
  await expect(overlay).toHaveCount(0);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  // Escape closes it without attaching anything.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["x"], "probe.txt", { type: "text/plain" }));
    document.querySelector('[data-testid="composer"]')!.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(overlay).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  await expect(chips(page)).toHaveCount(1);
});

test("drop-overlay-native-drag", async () => {
  // A drag the browser itself dispatches (as from Finder), not a scripted event: between its
  // listeners the JS stack is empty, so React commits the overlay's close mid-dispatch.
  const { page } = await chatWithProject();
  const cdp = await page.context().newCDPSession(page);
  const box = (await page.getByTestId("composer").boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const data = { items: [], files: [media("photo.jpg")], dragOperationsMask: 1 };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...at, data });
  const overlay = page.getByTestId("chat-drop-overlay");
  await expect(overlay).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...at, data });
  await cdp.send("Input.dispatchDragEvent", { type: "drop", ...at, data });
  await expect(overlay).toHaveCount(0);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("[Image #1] ");
  await cdp.detach();
});

test("paste-image", async () => {
  const { page } = await chatWithProject();
  await pasteFiles(page, "composer-input", [{ path: media("red.png"), mime: "image/png" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("[Image #1] ");
  await screenshot(page, "paste-image", "chip-ready");
  await send(page, "echo pasted");
  await expect(assistant(page)).toHaveText("You said: echo pasted", { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(page.getByTestId("message-attachment")).toHaveCount(1);
  await imageLoaded(page.getByTestId("message-attachment"));
  await screenshot(page, "paste-image", "sent");
});

const THEME_IDS = ["graphite", "onyx", "charcoal", "stone", "midnight", "ember", "forest", "daylight", "mist", "sage"] as const;
const LIGHT_THEME_IDS: ReadonlySet<string> = new Set(["daylight", "mist", "sage"]);
const setTheme = (page: Page, id: string): Promise<void> =>
  page.evaluate((themeId) => {
    document.documentElement.dataset.theme = themeId.id;
    document.documentElement.dataset.scheme = themeId.light ? "light" : "dark";
  }, { id, light: LIGHT_THEME_IDS.has(id) });
/** Resolve any CSS colour string (including `color(srgb ...)` from `color-mix`) to RGB via a 1x1 canvas. */
const resolveRgb = (page: Page, colors: string[]): Promise<Array<[number, number, number]>> =>
  page.evaluate((list) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    return list.map((color) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b] as [number, number, number];
    });
  }, colors);
function contrast(a: [number, number, number], b: [number, number, number]): number {
  const lum = ([r, g, b]: [number, number, number]): number => {
    const [R, G, B] = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * R! + 0.7152 * G! + 0.0722 * B!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test("composer-focus-ring", async () => {
  const { page } = await chatWithProject();
  const form = page.getByTestId("composer").locator("form");
  const group = form.locator('[data-slot="input-group"]');
  const borderTopColorOf = (): Promise<string> => form.evaluate((el) => getComputedStyle(el).borderTopColor);
  const rootVar = (name: string): Promise<string> =>
    page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  const shadowOf = (loc: Locator): Promise<string> => loc.evaluate((el) => getComputedStyle(el).boxShadow);
  try {
    for (const id of THEME_IDS) {
      await setTheme(page, id);
      await page.getByTestId("composer-input").blur();
      // Resting: hairline border, no ring, no shadow.
      expect(await form.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("1px");
      await expect.poll(() => shadowOf(form)).toBe("none");
      expect(await shadowOf(group)).toBe("none");
      await expect
        .poll(async () => {
          // UI v3 (ComposerSlack): the resting edge is the text at 16 % (`--control-ring`).
          const [rest, themeBorder] = await resolveRgb(page, [await borderTopColorOf(), await rootVar("--control-ring")]);
          return JSON.stringify(rest) === JSON.stringify(themeBorder);
        })
        .toBe(true);
      await screenshot(page, "composer-focus-ring", `${id}-resting`);
      await page.getByTestId("composer-input").focus();
      // Focused: the shared InputGroup ring is gone, the frame lifts, the border passes 3:1 on --bg.
      expect(await shadowOf(group)).toBe("none");
      await expect.poll(() => shadowOf(form)).not.toBe("none");
      await expect
        .poll(async () => {
          const [border, bg] = await resolveRgb(page, [await borderTopColorOf(), await rootVar("--bg")]);
          return contrast(border!, bg!);
        })
        .toBeGreaterThanOrEqual(3);
      await screenshot(page, "composer-focus-ring", `${id}-focused`);
    }
    const transition = (): Promise<{ duration: string; property: string }> =>
      form.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { duration: cs.transitionDuration, property: cs.transitionProperty };
      });
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect((await transition()).duration).toBe("0s");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const motion = await transition();
    expect(motion.duration).not.toBe("0s");
    expect(motion.property).toContain("border-color");
    expect(motion.property).toContain("box-shadow");
  } finally {
    await setTheme(page, "graphite");
    await page.emulateMedia({ reducedMotion: null });
  }
});

const tagsOf = (scope: Locator): Promise<string[]> =>
  scope.getByTestId("attachment-tag").evaluateAll((els) => els.map((el) => el.textContent ?? ""));
const chipTags = (page: Page): Promise<(string | null)[]> =>
  chips(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-tag")));

/**
 * The composer's tag highlight, probed against the textarea itself: for each visible tint, the
 * textarea caret offsets hit-tested at its first glyph's left edge and its last glyph's right edge.
 * The mirror is `pointer-events: none` and under the textarea, so the hit test lands on the
 * textarea; a tint that sits exactly under its tag reads back the tag's own start and end.
 */
type MarkProbe = { offset: number; end: number; atStart: number | null; atEnd: number | null };
const probeMarks = (page: Page): Promise<MarkProbe[]> =>
  page.evaluate(() => {
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!;
    const r = input.getBoundingClientRect();
    const clip = {
      left: r.left + input.clientLeft,
      top: r.top + input.clientTop,
      right: r.left + input.clientLeft + input.clientWidth,
      bottom: r.top + input.clientTop + input.clientHeight,
    };
    const inside = (b: DOMRect) =>
      b.left >= clip.left - 0.5 && b.right <= clip.right + 0.5 && b.top >= clip.top - 0.5 && b.bottom <= clip.bottom + 0.5;
    const caretAt = (x: number, y: number): number | null => {
      const pos = document.caretPositionFromPoint(x, y);
      return pos !== null && pos.offsetNode === input ? pos.offset : null;
    };
    const out: Array<{ offset: number; end: number; atStart: number | null; atEnd: number | null }> = [];
    for (const mark of document.querySelectorAll<HTMLElement>('[data-testid="composer-tag-mark"]')) {
      const node = mark.firstChild;
      if (node === null) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((b) => b.width > 0);
      const first = rects[0];
      const last = rects.at(-1);
      if (first === undefined || last === undefined || !rects.every(inside)) continue;
      const offset = Number(mark.dataset.offset);
      out.push({
        offset,
        end: offset + (node.textContent ?? "").length,
        atStart: caretAt(first.left + 1, first.top + first.height / 2),
        atEnd: caretAt(last.right - 1, last.top + last.height / 2),
      });
    }
    return out;
  });
/** The probes whose tint does not sit exactly under its tag (empty when every one is aligned). */
const misaligned = (probes: MarkProbe[]): MarkProbe[] =>
  probes.filter((p) => p.atStart !== p.offset || p.atEnd !== p.end);
/** Where the mirror's box or text metrics differ from the textarea's (empty when they match). */
const boxesMatch = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const input = document.querySelector<HTMLElement>('[data-testid="composer-input"]')!;
    const mirror = document.querySelector<HTMLElement>('[data-testid="composer-tag-highlight"]')!;
    const a = input.getBoundingClientRect();
    const b = mirror.getBoundingClientRect();
    const diffs: string[] = [];
    for (const side of ["top", "right", "bottom", "left"] as const) {
      if (Math.abs(a[side] - b[side]) > 0.5) diffs.push(`${side}: ${a[side]} vs ${b[side]}`);
    }
    const ca = getComputedStyle(input);
    const cb = getComputedStyle(mirror);
    const props = [
      "fontFamily",
      "fontSize",
      "lineHeight",
      "letterSpacing",
      "paddingLeft",
      "paddingTop",
      "whiteSpace",
      "overflowWrap",
      "scrollbarGutter",
    ] as const;
    for (const p of props) if (ca[p] !== cb[p]) diffs.push(`${p}: ${ca[p]} vs ${cb[p]}`);
    return diffs;
  });
const kindsOf = (scope: Locator): Promise<(string | null)[]> =>
  scope.getByTestId("attachment-tag").evaluateAll((els) => els.map((el) => el.getAttribute("data-tag-kind")));
const highlightMarks = (page: Page): Locator => page.getByTestId("composer-tag-mark");

test("attachment-tags", async () => {
  const { page } = await chatWithProject();
  const input = page.getByTestId("composer-input");
  await input.fill("echo look at ");
  await input.press("End");
  await attach(page, [{ path: media("red.png"), mime: "image/png" }]);
  await expect(input).toHaveValue("echo look at [Image #1] ");
  // A paste lands at the caret too; a non-image is a "File".
  await pasteFiles(page, "composer-input", [{ path: media("photo.jpg"), mime: "image/jpeg" }]);
  await dropFiles(page, "composer", [{ path: media("clip.webm"), mime: "video/webm" }]);
  await expect(input).toHaveValue("echo look at [Image #1] [Image #2] [File #3] ");
  await expect(readyChips(page)).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  expect(await chipTags(page)).toEqual(["[Image #1]", "[Image #2]", "[File #3]"]);
  expect(await tagsOf(page.getByTestId("attachment-tray"))).toEqual(["[Image #1]", "[Image #2]", "[File #3]"]);
  await screenshot(page, "attachment-tags", "tagged");
  expect(await kindsOf(page.getByTestId("attachment-tray"))).toEqual(["image", "image", "file"]);
  // The input tints each tag behind its text, exactly under it, in its chip's colour.
  const highlight = page.getByTestId("composer-tag-highlight");
  await expect(highlight).toHaveAttribute("aria-hidden", "true");
  await expect(highlightMarks(page)).toHaveCount(3);
  expect(
    await highlightMarks(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-tag-kind"))),
  ).toEqual(["image", "image", "file"]);
  await expect.poll(() => boxesMatch(page)).toEqual([]);
  const tagged = await probeMarks(page);
  expect(tagged).toHaveLength(3);
  expect(misaligned(tagged)).toEqual([]);
  for (const kind of ["image", "file"] as const) {
    const bgOf = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
    const [markBg, chipBg] = await resolveRgb(page, [
      await bgOf(page.locator(`[data-testid="composer-tag-mark"][data-tag-kind="${kind}"]`).first()),
      await bgOf(page.getByTestId("attachment-tray").locator(`[data-tag-kind="${kind}"]`).first()),
    ]);
    expect(markBg, `${kind} tint matches its chip`).toEqual(chipBg);
  }
  // Each theme's tag colours stay readable and the two kinds stay apart.
  const tray = page.getByTestId("attachment-tray");
  const paint = (tag: Locator) =>
    tag.evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.color, cs.backgroundColor];
    });
  for (const id of THEME_IDS) {
    await setTheme(page, id);
    const [imgFg, imgBg] = await resolveRgb(page, await paint(tray.locator('[data-tag-kind="image"]').first()));
    const [fileFg, fileBg] = await resolveRgb(page, await paint(tray.locator('[data-tag-kind="file"]').first()));
    expect(contrast(imgFg!, imgBg!), `${id} image tag`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(fileFg!, fileBg!), `${id} file tag`).toBeGreaterThanOrEqual(4.5);
    expect(imgBg, `${id} tag backgrounds differ`).not.toEqual(fileBg);
  }
  await setTheme(page, "graphite");

  // Removing a chip takes its tag out of the text; its number is never handed out again.
  await chips(page).first().getByTestId("attachment-remove").click();
  await expect(input).toHaveValue("echo look at [Image #2] [File #3] ");
  await expect(highlightMarks(page)).toHaveCount(2);
  await expect.poll(async () => misaligned(await probeMarks(page))).toEqual([]);
  expect(await probeMarks(page)).toHaveLength(2);
  await attach(page, [{ path: media("red.png"), mime: "image/png" }]);
  await expect(input).toHaveValue("echo look at [Image #2] [File #3] [Image #4] ");
  await expect(readyChips(page)).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  expect(await chipTags(page)).toEqual(["[Image #2]", "[File #3]", "[Image #4]"]);

  // A draft taller than the input: the tints scroll with the text, down to the last empty line.
  // About 15 lines at the full 718px width, well past `max-h-48` (8 lines); `[Image #4]` sits in
  // the last few lines so it is in view once scrolled to the bottom, at full width and at 320px.
  const lorem = Array.from({ length: 80 }, () => "lorem ipsum ");
  lorem[10] += "[Image #2]\n";
  lorem[40] += "[File #3]\n";
  lorem[76] += "[Image #4]\n";
  await input.fill(`${lorem.join("")}\n\n`);
  await expect(highlightMarks(page)).toHaveCount(3);
  await input.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const scrollTops = () =>
    page.evaluate(() => [
      document.querySelector('[data-testid="composer-input"]')!.scrollTop,
      document.querySelector('[data-testid="composer-tag-highlight"]')!.scrollTop,
    ]);
  await expect
    .poll(async () => {
      const [inputTop, mirrorTop] = await scrollTops();
      return inputTop! > 0 && inputTop === mirrorTop;
    })
    .toBe(true);
  await expect.poll(() => boxesMatch(page)).toEqual([]);
  const scrolled = await probeMarks(page);
  expect(scrolled.length).toBeGreaterThan(0);
  expect(misaligned(scrolled)).toEqual([]);
  await screenshot(page, "attachment-tags", "scrolled");

  // A narrow panel rewraps the text; the tints rewrap with it (a tag may break at its space).
  const composer = page.getByTestId("composer");
  try {
    await composer.evaluate((el) => {
      el.style.width = "320px";
    });
    // Rewrapping keeps the old scrollTop; back to the bottom so `[Image #4]` is in view.
    await input.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect
      .poll(async () => {
        const [inputTop, mirrorTop] = await scrollTops();
        return inputTop! > 0 && inputTop === mirrorTop;
      })
      .toBe(true);
    await expect.poll(() => boxesMatch(page)).toEqual([]);
    await expect
      .poll(async () => {
        const probes = await probeMarks(page);
        return probes.length > 0 && misaligned(probes).length === 0;
      })
      .toBe(true);
    expect(misaligned(await probeMarks(page))).toEqual([]);
    await screenshot(page, "attachment-tags", "narrow");
  } finally {
    await composer.evaluate((el) => {
      el.style.removeProperty("width");
    });
  }

  // Deleting a tag's text keeps the attachment.
  await input.fill("echo compare [Image #4] with [Image #2]");
  await expect(chips(page)).toHaveCount(3);
  await screenshot(page, "attachment-tags", "tag-text-deleted");

  // On send the tags follow the attachments' order (#2, #3, #4 become #1, #2, #3): what the agent read.
  await page.getByTestId("composer-send").click();
  const sentText = "echo compare [Image #3] with [Image #1]";
  await expect(assistant(page)).toHaveText(`You said: ${sentText}`, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  await expect(input).toHaveValue("");
  const message = page.getByTestId("message-user").last();
  await expect(message.getByTestId("message-user-text")).toHaveText(sentText);
  // Each thumbnail shows its tag, then the text's two tags render as chips.
  expect(await tagsOf(message)).toEqual(["[Image #1]", "[File #2]", "[Image #3]", "[Image #3]", "[Image #1]"]);
  expect(await tagsOf(message.getByTestId("message-user-text"))).toEqual(["[Image #3]", "[Image #1]"]);
  expect(await kindsOf(message)).toEqual(["image", "file", "image", "image", "image"]);
  await screenshot(page, "attachment-tags", "sent");

  // The next message numbers from #1 again.
  await attach(page, [{ path: media("red.png"), mime: "image/png" }]);
  await expect(input).toHaveValue("[Image #1] ");
  evidence("attachment-tags", { sentText, sentTags: await tagsOf(message) });
});

test("attachment-mention-menu", async () => {
  const { page } = await chatWithProject();
  const input = page.getByTestId("composer-input");
  const menu = page.getByTestId("mention-menu");
  const options = page.getByTestId("mention-option");
  // No attachments: `@` is only a character.
  await input.click();
  await page.keyboard.type("@");
  await expect(input).toHaveValue("@");
  await expect(menu).toHaveCount(0);
  await input.fill("");

  await attach(page, [
    { path: media("red.png"), mime: "image/png" },
    { path: media("photo.jpg"), mime: "image/jpeg" },
  ]);
  await expect(readyChips(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await input.fill("echo see ");
  await input.press("End");
  // An address is not a mention.
  await page.keyboard.type("me@");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");

  await page.keyboard.type("@");
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("role", "listbox");
  await expect(page.getByRole("listbox", { name: "Attachments" }).getByRole("option")).toHaveCount(2);
  await expect(input).toHaveAttribute("aria-controls", (await menu.getAttribute("id"))!);
  await expect(options).toHaveText(["[Image #1]red.png", "[Image #2]photo.jpg"]);
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await options.first().getAttribute("id"))!);
  await screenshot(page, "attachment-mention-menu", "open");
  expect(await kindsOf(menu)).toEqual(["image", "image"]);
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  // Enter picks the row; it never sends the message.
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("echo see [Image #2] ");
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("message-user")).toHaveCount(0);
  // Closed, the input points at no menu.
  await expect(input).not.toHaveAttribute("aria-controls", /.+/);
  await expect(input).not.toHaveAttribute("aria-activedescendant", /.+/);

  // Shift+Enter is still a newline: it picks nothing and the line break closes the menu.
  await page.keyboard.type("@");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Shift+Enter");
  await expect(input).toHaveValue("echo see [Image #2] @\n");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");

  // What follows `@` narrows the list.
  await page.keyboard.type("and @red");
  await expect(options).toHaveText(["[Image #1]red.png"]);
  await screenshot(page, "attachment-mention-menu", "filtered");
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("echo see [Image #2] and [Image #1] ");

  // Escape closes only the menu, leaving the `@` typed.
  await page.keyboard.type("@");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue("echo see [Image #2] and [Image #1] @");
  await expect(page.getByTestId("composer")).toBeVisible();
  await page.keyboard.press("Backspace");

  // A click picks a row too.
  await page.keyboard.type("then @");
  await options.nth(1).click();
  await expect(input).toHaveValue("echo see [Image #2] and [Image #1] then [Image #2] ");
  await expect(input).toBeFocused();

  await page.keyboard.press("Enter");
  const sentText = "echo see [Image #2] and [Image #1] then [Image #2]";
  await expect(assistant(page)).toHaveText(`You said: ${sentText}`, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const message = page.getByTestId("message-user").last();
  expect(await tagsOf(message.getByTestId("message-user-text"))).toEqual(["[Image #2]", "[Image #1]", "[Image #2]"]);
  await screenshot(page, "attachment-mention-menu", "sent");
  evidence("attachment-mention-menu", { sentText });
});

test("attachment-tag-twice", async () => {
  const { page } = await chatWithProject();
  const input = page.getByTestId("composer-input");
  await attach(page, [
    { path: media("red.png"), mime: "image/png" },
    { path: media("photo.jpg"), mime: "image/jpeg" },
  ]);
  await expect(readyChips(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await input.fill("echo [Image #2] then [Image #2], not [Image #1] or [Image #1]");
  // Removing a chip takes every occurrence of its tag, each with one space.
  await chips(page).first().getByTestId("attachment-remove").click();
  await expect(input).toHaveValue("echo [Image #2] then [Image #2], not or");
  await screenshot(page, "attachment-tag-twice", "removed");

  // A tag naming no attachment (here the removed one, typed back) loses its brackets on send:
  // renumbered, it would name photo.jpg, which is now #1.
  await input.fill("echo [Image #2] then [Image #2], not [Image #1]");
  await page.getByTestId("composer-send").click();
  const sentText = "echo [Image #1] then [Image #1], not Image #1";
  await expect(assistant(page)).toHaveText(`You said: ${sentText}`, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const message = page.getByTestId("message-user").last();
  await expect(message.getByTestId("message-user-text")).toHaveText(sentText);
  expect(await tagsOf(message.getByTestId("message-user-text"))).toEqual(["[Image #1]", "[Image #1]"]);
  await screenshot(page, "attachment-tag-twice", "sent");
  evidence("attachment-tag-twice", { sentText });
});

test("attachment-tags-failed-send", async () => {
  const { launched, page } = await chatWithProject();
  const input = page.getByTestId("composer-input");
  await send(page, "echo first");
  await completed(page);
  const id = await threadId(page);

  await attach(page, [
    { path: media("red.png"), mime: "image/png" },
    { path: media("photo.jpg"), mime: "image/jpeg" },
    { path: media("clip.webm"), mime: "video/webm" },
  ]);
  await expect(readyChips(page)).toHaveCount(3, { timeout: UI_TIMEOUT_MS });
  await chips(page).first().getByTestId("attachment-remove").click();
  await expect(readyChips(page)).toHaveCount(2);
  await input.fill("echo see [Image #2] and [File #3]");
  // Another message takes photo.jpg first, so this send is refused ("already-sent").
  const photoId = attachmentRows(launched.dataDir).find((r) => r.mime === "image/jpeg" && r.threadId === null)?.id;
  expect(photoId).toBeTruthy();
  const stolen = await rawRpc(page, "SendMessage", { threadId: id, text: "echo stolen", attachmentIds: [photoId!] });
  expect(stolen.ok).toBe(true);
  await completed(page);

  await page.getByTestId("composer-send").click();
  // The text and tray come back as they were sent: tags renumbered to the tray's order, each
  // still labelled by its kind, the refused one marked.
  await expect(input).toHaveValue("echo see [Image #1] and [File #2]", { timeout: UI_TIMEOUT_MS });
  await expect(chips(page)).toHaveCount(2);
  expect(await chipTags(page)).toEqual(["[Image #1]", "[File #2]"]);
  await expect(chips(page).first()).toHaveAttribute("data-state", "error");
  await screenshot(page, "attachment-tags-failed-send", "restored");

  // Removing the refused one takes its tag; the rest sends, compacted again.
  await chips(page).first().getByTestId("attachment-remove").click();
  await expect(input).toHaveValue("echo see and [File #2]");
  await page.getByTestId("composer-send").click();
  const sentText = "echo see and [File #1]";
  await expect(assistant(page)).toHaveText(`You said: ${sentText}`, { timeout: UI_TIMEOUT_MS });
  await completed(page);
  const message = page.getByTestId("message-user").last();
  expect(await tagsOf(message)).toEqual(["[File #1]", "[File #1]"]);
  await screenshot(page, "attachment-tags-failed-send", "sent");
  evidence("attachment-tags-failed-send", { restored: ["[Image #1]", "[File #2]"], sentText });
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

test("attachment-spoofed-type", async () => {
  // A file the OS called image/png whose bytes are text: it attaches as what the bytes are (any file
  // attaches, 2026-12-10), never as an image, and its tag follows: [Image #1] becomes [File #1].
  const { launched, page } = await chatWithProject();
  await attach(page, [{ name: "fake.png", bytes: Buffer.from(FAKE_PNG_TEXT), mime: "image/png" }]);
  const chip = readyChips(page);
  await expect(chip).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(chip).toHaveAttribute("data-kind", "text");
  await expect(chip).toHaveAttribute("data-tag", "[File #1]");
  await expect(page.getByTestId("composer-input")).toHaveValue("[File #1] ");
  // Stored as inert text, never with the image's extension.
  expect(attachmentFiles(launched.dataDir).filter((f) => !f.startsWith(".partial/")).every((f) => f.endsWith(".txt"))).toBe(true);
  expect(attachmentRows(launched.dataDir).map((r) => r.kind)).toEqual(["text"]);
  await screenshot(page, "attachment-spoofed-type", "text-chip");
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
    { fixture: "clip.mov", bytes: readFileSync(media("clip.mov")), name: "clip.mp4", declared: "video/mp4", expect: "video/quicktime" },
    // Any file attaches (owner request 2026-12-10): a type outside the media list is a file (or text), never media.
    { fixture: "clip.mov", bytes: readFileSync(media("clip.mov")), name: "clip.mov", declared: "video/quicktime", expect: "video/quicktime" },
    { fixture: "vector.svg", bytes: readFileSync(media("vector.svg")), name: "vector.png", declared: "image/png", expect: "text/plain" },
    { fixture: "vector.svg", bytes: readFileSync(media("vector.svg")), name: "vector.svg", declared: "image/svg+xml", expect: "image/svg+xml" },
    { fixture: "fake.png (text)", bytes: Buffer.from(FAKE_PNG_TEXT), name: "fake.png", declared: "image/png", expect: "text/plain" },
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
  // Every rejected upload left nothing behind; only the accepted ones are stored.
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
  await expect(unavailable).toHaveCount(3);
  const texts = (await unavailable.allTextContents()).map((t) => t.trim());
  expect(texts[0]).toContain("remote");
  expect(texts[0]).toContain("https://example.com/remote.png");
  expect(texts[1]).toContain("loopback");
  expect(texts[1]).toContain("http://127.0.0.1:9/probe.png");
  // A markdown image the server refuses reads as its alt and the path the agent wrote.
  expect(texts[2]).toBe("escape shots/escape.png");
  expect(await reply.textContent()).not.toContain(PLACEHOLDER_HOST);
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
    (u) =>
      u.includes("example.com") ||
      u.includes("127.0.0.1:9/") ||
      u.startsWith("file:///etc") ||
      u.includes(PLACEHOLDER_HOST),
  );
  const httpOffFiles = requests.filter((u) => u.startsWith("http") && !u.startsWith(`${origin}/files?cap=`));
  expect(offOrigin).toEqual([]);
  expect(httpOffFiles).toEqual([]);
  evidence("agent-media-denied", {
    codeSpans: verdicts,
    markdownImages: [
      { alt: "remote", src: "https://example.com/remote.png", rendered: false, shownAs: texts[0] },
      { alt: "loopback", src: "http://127.0.0.1:9/probe.png", rendered: false, shownAs: texts[1] },
      { alt: "file url", src: "file:///etc/hosts.png", rendered: false, shownAs: texts[3] },
      { alt: "escape", src: "shots/escape.png", rendered: false, shownAs: texts[2] },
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
  await openSteps(page);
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

test("media-zoom-gallery", async () => {
  const { page } = await mediaPathsRendered();
  const thumbs = page.locator('[data-testid="agent-media"][data-kind="image"]');
  const total = await thumbs.count();
  expect(total, "the fixture renders several images").toBeGreaterThan(1);
  await thumbs.first().click();
  const zoom = page.getByTestId("media-zoom");
  const img = zoom.locator("img");
  await expect(zoom).toHaveAttribute("data-index", "0");
  await expect(zoom.getByTestId("media-zoom-counter")).toHaveText(`1 / ${total}`);
  await expect(zoom.getByTestId("media-zoom-prev")).toHaveCount(0);
  const first = await img.getAttribute("src");
  // Keyboard: → steps on, ← steps back.
  await page.keyboard.press("ArrowRight");
  await expect(zoom).toHaveAttribute("data-index", "1");
  await expect(img).not.toHaveAttribute("src", first!);
  await expect(img).toHaveAttribute("src", (await thumbs.nth(1).getAttribute("src"))!);
  await expect(zoom).toHaveCSS("opacity", "1"); // the open animation has settled
  await screenshot(page, "media-zoom-gallery", "second");
  await page.keyboard.press("ArrowLeft");
  await expect(zoom).toHaveAttribute("data-index", "0");
  await expect(img).toHaveAttribute("src", first!);
  // Mouse: the side buttons do the same.
  await zoom.getByTestId("media-zoom-next").click();
  await expect(zoom).toHaveAttribute("data-index", "1");
  await zoom.getByTestId("media-zoom-prev").click();
  await expect(zoom).toHaveAttribute("data-index", "0");
  // The last image has no next.
  for (let i = 1; i < total; i++) await page.keyboard.press("ArrowRight");
  await expect(zoom).toHaveAttribute("data-index", String(total - 1));
  await expect(zoom.getByTestId("media-zoom-next")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
});

test("media-zoom-scale", async () => {
  const { page } = await mediaPathsRendered();
  const thumbs = page.locator('[data-testid="agent-media"][data-kind="image"]');
  await thumbs.first().click();
  const zoom = page.getByTestId("media-zoom");
  const stage = zoom.getByTestId("media-zoom-stage");
  const level = zoom.getByTestId("media-zoom-level");
  const scaleOf = async () => Number(await zoom.getAttribute("data-scale"));
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  await expect(level).toHaveText("100%");
  await expect(zoom.getByTestId("media-zoom-out")).toHaveAttribute("aria-disabled", "true");
  // The very first wheel after opening zooms (the stage mounts in a portal after the first render).
  const firstBox = (await stage.boundingBox())!;
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
  await page.mouse.wheel(0, -200);
  await expect.poll(scaleOf).toBeGreaterThan(1);
  await page.keyboard.press("0");
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  // Keyboard: + zooms in a step, - back, 0 resets.
  await page.keyboard.press("+");
  await expect(zoom).toHaveAttribute("data-scale", "1.50");
  await expect(level).toHaveText("150%");
  await page.keyboard.press("-");
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  // Buttons.
  await zoom.getByTestId("media-zoom-in").click();
  await zoom.getByTestId("media-zoom-in").click();
  await expect(zoom).toHaveAttribute("data-scale", "2.25");
  // Zooming out to 1x with the button keeps the keys working (focus stays in the viewer).
  await zoom.getByTestId("media-zoom-out").click();
  await zoom.getByTestId("media-zoom-out").click();
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  await page.keyboard.press("+");
  await expect(zoom).toHaveAttribute("data-scale", "1.50");
  await page.keyboard.press("0");
  await zoom.getByTestId("media-zoom-in").click();
  await zoom.getByTestId("media-zoom-in").click();
  await level.click();
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  // Wheel toward the pointer zooms in; the page behind does not scroll.
  const box = (await stage.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.wheel(0, -300);
  await expect.poll(scaleOf).toBeGreaterThan(1.5);
  await expect(zoom).toBeVisible();
  // Drag pans while zoomed: the image's transform moves.
  const img = stage.locator("img");
  const before = await img.evaluate((el) => (el as HTMLElement).style.transform);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => img.evaluate((el) => (el as HTMLElement).style.transform)).not.toBe(before);
  await expect(zoom).toHaveCSS("opacity", "1");
  await screenshot(page, "media-zoom-scale", "zoomed");
  // Double click on a zoomed image resets; on an unzoomed one zooms in.
  await stage.dblclick();
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  await stage.dblclick();
  await expect(zoom).toHaveAttribute("data-scale", "2.50");
  // A step to another image starts unzoomed.
  await page.keyboard.press("ArrowRight");
  await expect(zoom).toHaveAttribute("data-index", "1");
  await expect(zoom).toHaveAttribute("data-scale", "1.00");
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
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

/** How long the respawned server is kept frozen: at least two hanging dials (3 s open timeout + 2 s). */
const OUTAGE_HOLD_MS = 8_000;
const RESPAWN_POLL_MS = 5;
const RESPAWNED_LOG = "(respawned)";
/** Utility-process children of the Electron main process: the server, old or respawned. */
const serverChildren = (mainPid: number): number[] => {
  let out = "";
  try {
    out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  return out
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => Number(cols[1]) === mainPid && cols.slice(2).join(" ").includes("--type=utility"))
    .map((cols) => Number(cols[0]));
};

type MediaSamples = { samples: number; minMedia: number; maxUnavailable: number };

/** Counts agent media and text fallbacks on every DOM change, from now on. */
const startMediaSampler = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const s = { samples: 0, minMedia: Number.MAX_SAFE_INTEGER, maxUnavailable: 0 };
    (window as unknown as { __mediaSamples: typeof s }).__mediaSamples = s;
    const sample = () => {
      s.samples += 1;
      s.minMedia = Math.min(s.minMedia, document.querySelectorAll('[data-testid="agent-media"]').length);
      s.maxUnavailable = Math.max(
        s.maxUnavailable,
        document.querySelectorAll('[data-testid="media-unavailable"]').length,
      );
    };
    sample();
    new MutationObserver(sample).observe(document.body, { subtree: true, childList: true, attributes: true });
  });

const mediaSamples = (page: Page): Promise<MediaSamples> =>
  page.evaluate(() => (window as unknown as { __mediaSamples: MediaSamples }).__mediaSamples);

/** Server/main output for evidence: no token, no capability, no full digest. */
const redactOutput = (output: string, token: string): string =>
  output
    .split(token)
    .join("<token>")
    .replace(/cap=[^&\s"']+/g, "cap=<cap>")
    .replace(/[0-9a-f]{64}/g, "<digest>");

test("media-after-server-respawn", async () => {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);
  const { launched, page } = await mediaPathsRendered();
  const all = agentMedia(page);
  await expect(all).toHaveCount(4);
  const before = await all.evaluateAll((els) =>
    els.map((el) => (el as HTMLImageElement | HTMLVideoElement).currentSrc),
  );
  const token = await tokenOf(page);
  const pid = await serverPid(page);
  await startMediaSampler(page);
  await screenshot(page, "media-after-server-respawn", "before-kill");
  const mainPid = launched.app.process().pid!;
  const known = serverChildren(mainPid);
  expect(known).toContain(pid);
  const killedAt = Date.now();
  const timings: Record<string, number> = {};
  let held: number | null = null;
  try {
    process.kill(pid);
    const banner = page.getByTestId("connection-banner");
    // Hold the outage open: freeze the respawned server once it listens. The kernel still
    // accepts TCP, so every dial hangs until its 3 s open timeout. Each such dial used to
    // count as a connect, re-grant every source on the dialing client, and cache the
    // failed answer as text; the sampler below catches that flip.
    await expect
      .poll(() => launched.output().includes(RESPAWNED_LOG), {
        timeout: RECONNECT_TIMEOUT_MS,
        intervals: [RESPAWN_POLL_MS],
      })
      .toBe(true);
    held = serverChildren(mainPid).find((p) => !known.includes(p))!;
    expect(held).toBeDefined();
    process.kill(held, "SIGSTOP");
    timings.heldAtMs = Date.now() - killedAt;
    await expect(banner).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
    timings.bannerShownMs = Date.now() - killedAt;
    await page.waitForTimeout(OUTAGE_HOLD_MS);
    await expect(banner).toBeVisible();
    process.kill(held, "SIGCONT");
    held = null;
    timings.releasedAtMs = Date.now() - killedAt;
    await expect(banner).toHaveCount(0, { timeout: RECONNECT_TIMEOUT_MS });
    timings.bannerGoneMs = Date.now() - killedAt;
    // Images and videos alike: a fresh src that loaded (decoded, or metadata read).
    const regranted = async (): Promise<boolean> => {
      const now = await all.evaluateAll((els) =>
        els.map((el) =>
          el instanceof HTMLVideoElement
            ? { src: el.currentSrc, loaded: el.readyState >= 1 }
            : { src: (el as HTMLImageElement).currentSrc, loaded: (el as HTMLImageElement).naturalWidth > 0 },
        ),
      );
      return now.length === before.length && now.every((n) => n.loaded && !before.includes(n.src));
    };
    await expect.poll(regranted, { timeout: REGRANT_TIMEOUT_MS }).toBe(true);
    timings.regrantedMs = Date.now() - killedAt;
    // The outage never turned media into text, and nothing vanished meanwhile.
    const samples = await mediaSamples(page);
    expect(samples.maxUnavailable).toBe(0);
    expect(samples.minMedia).toBe(before.length);
    // The old capabilities died with the old server.
    const oldStatus = (await fetchFiles(page, new URL(before[0]!).pathname + new URL(before[0]!).search)).status;
    expect(oldStatus).toBe(HTTP.notFound);
    evidence("media-after-server-respawn", {
      media: { images: 2, videos: 2 },
      timings,
      samples,
      oldCapStatus: oldStatus,
    });
  } catch (error) {
    if (held !== null) process.kill(held, "SIGCONT");
    // The next flake must be diagnosable: when the old server exited, and what it said.
    evidence("media-after-server-respawn", {
      failed: true,
      timings,
      elapsedMs: Date.now() - killedAt,
      samples: await mediaSamples(page).catch(() => null),
      output: redactOutput(launched.output(), token),
    });
    throw error;
  }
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
  await expect(second.page.getByTestId("sidebar-project")).toBeAttached({ timeout: UI_TIMEOUT_MS });
  await expect.poll(() => second.output(), { timeout: UI_TIMEOUT_MS }).toContain(GC_LOG);
  expect(attachmentFiles(dataDir)).toEqual([]);
  expect(attachmentRows(dataDir)).toEqual([]);
  await screenshot(second.page, "pending-attachments-gc", "collected");
});

const UPLOAD_CHUNK_BYTES = 524_288;
const VIDEO_MAX_BYTES = 104_857_600;
const MAX_PENDING_UPLOADS = 16;
const MAX_PENDING_UPLOAD_BYTES = 1_073_741_824;
/** Three chunks, the last one partial. */
const MULTI_CHUNK_BYTES = 1_300_000;
/** Enough chunks (180) that the upload is still running when the chip is removed. */
const CANCEL_UPLOAD_BYTES = 180 * UPLOAD_CHUNK_BYTES;
const DROP_DECLARED_BYTES = 1_000;
const DROP_SENT_BYTES = 500;
const SMALL_DECLARED_BYTES = 10;
const PNG_IEND_BYTES = 12;
const PNG_CHUNK_OVERHEAD = 12;
/** Ancillary, private, safe-to-copy: every decoder skips it. */
const PNG_PAD_CHUNK_TYPE = "zpAd";
const PARTIAL_PREFIX = ".partial/";
const DROP_LOG = (n: number) => `dropped ${n} upload(s): connection closed`;
const DISCARD_LOG = /upload [0-9a-f-]{36} discarded/;
const APPEND_FRAME = '"tag":"AppendAttachmentChunk"';
const COMMIT_FRAME = '"tag":"CommitAttachment"';
/** After a cancel, how long the test watches for further chunks. */
const CANCEL_SETTLE_MS = 1_500;

/** A real PNG of exactly `total` bytes: `source` with a padding chunk before IEND. */
function paddedPng(source: Buffer, total: number): Buffer {
  const head = source.subarray(0, source.length - PNG_IEND_BYTES);
  const iend = source.subarray(source.length - PNG_IEND_BYTES);
  const dataLength = total - source.length - PNG_CHUNK_OVERHEAD;
  const type = Buffer.from(PNG_PAD_CHUNK_TYPE, "ascii");
  const data = Buffer.alloc(dataLength);
  for (let i = 0; i < dataLength; i++) data[i] = (i * 31 + 7) & 0xff;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(dataLength);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([head, length, type, data, crc, iend]);
}

const partials = (dataDir: string): string[] =>
  attachmentFiles(dataDir).filter((f) => f.startsWith(PARTIAL_PREFIX));

const partialSize = (dataDir: string): number => {
  const [first] = partials(dataDir);
  if (first === undefined) return 0;
  try {
    return statSync(join(dataDir, "attachments", first)).size;
  } catch {
    return 0;
  }
};

test("attachment-multi-chunk", async () => {
  // A launch, a multi-chunk upload, a stopped and resumed server and several UI_TIMEOUT_MS polls:
  // more than the 30 s default in a loaded parallel lane (seen timing out). It checks bytes and
  // cleanup, not speed.
  test.setTimeout(120_000);
  const { launched, page } = await chatWithProject();
  const dir = mkdtempSync(join(tmpdir(), "aftermath-chunks-"));
  tempDirs.push(dir);
  const big = join(dir, "big.png");
  writeFileSync(big, paddedPng(readFileSync(media("red.png")), MULTI_CHUNK_BYTES));
  const chunks = Math.ceil(MULTI_CHUNK_BYTES / UPLOAD_CHUNK_BYTES);
  expect(chunks).toBe(3);

  // 1. Three chunks through the real uploader, then sent and served back byte for byte.
  await attach(page, [{ path: big, mime: "image/png" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "attachment-multi-chunk", "chip-ready");
  await send(page, "see-attachments");
  await expect(assistant(page)).toHaveText(`Received ${receivedLine("big.png", "image/png", big)}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
  const img = page.getByTestId("message-attachment");
  await imageLoaded(img);
  const served = await fetchFiles(page, await capUrlOf(img));
  expect(served.status).toBe(HTTP.ok);
  expect(served.body.length).toBe(MULTI_CHUNK_BYTES);
  expect(sha12(served.body)).toBe(sha12(big));
  await screenshot(page, "attachment-multi-chunk", "sent");

  // 2. A path into the attachments dir is shown only in the thread the attachment was sent in.
  const id = await threadId(page);
  const [row] = attachmentRows(launched.dataDir);
  expect(row?.threadId).toBe(id);
  // Sent: in its thread's own folder.
  const attachmentPath = join(launched.dataDir, "attachments", id, `${row!.id}.png`);
  const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"), { readOnly: true });
  const thread = (() => {
    try {
      return db.prepare("SELECT project_id AS projectId, agent, model FROM threads WHERE id = ?").get(id) as {
        projectId: string;
        agent: string;
        model: string;
      };
    } finally {
      db.close();
    }
  })();
  const other = await rawRpc(page, "CreateThread", { ...thread, permissionMode: "auto", title: "other" });
  expect(other.ok).toBe(true);
  const otherId = (other as { value: { id: string } }).value.id;
  const grantIn = async (tid: string) => {
    const rpc = await rpcSession(page);
    try {
      return await rpc.call("GrantMedia", { source: { kind: "path", threadId: tid, path: attachmentPath } });
    } finally {
      rpc.close();
    }
  };
  const own = await grantIn(id);
  const foreign = await grantIn(otherId);
  expect(own.ok).toBe(true);
  expect(reasonOf(foreign)).toBe("outside-roots");

  // 3. Removing a chip mid-upload stops the loop and deletes the partial file.
  // Count the renderer's Append/Commit frames: only sockets opened after this listener are
  // seen, so the page reloads (fresh sockets) and the thread is opened again.
  const frames = { appends: 0, commits: 0 };
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      const text = typeof payload === "string" ? payload : payload.toString("utf8");
      if (text.includes(APPEND_FRAME)) frames.appends += 1;
      if (text.includes(COMMIT_FRAME)) frames.commits += 1;
    }),
  );
  await page.reload();
  await page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`).click({ timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  // A real MP4 head (the first chunk is sniffed), padded out to many chunks.
  const clip = readFileSync(media("clip.mp4"));
  const long = join(dir, "long.mp4");
  writeFileSync(long, Buffer.concat([clip, Buffer.alloc(CANCEL_UPLOAD_BYTES - clip.length)]));
  const pid = await serverPid(page);
  // By path: Playwright refuses an in-memory buffer this large.
  await page.getByTestId("attach-input").setInputFiles(long);
  const uploading = page.locator('[data-testid="attachment-chip"][data-state="uploading"]');
  await expect(uploading).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect.poll(() => partialSize(launched.dataDir), { timeout: UI_TIMEOUT_MS, intervals: [20] }).toBeGreaterThan(0);
  // Freeze the server mid-upload, so the remove always lands before the last chunk: a fast
  // machine otherwise commits all 90 MB during the screenshot. The uploader sends one chunk
  // per acknowledgement, so at most the one chunk in flight is outstanding while frozen.
  process.kill(pid, "SIGSTOP");
  let partialAtCancel: number;
  let appendsAtRemove: number;
  try {
    await screenshot(page, "attachment-multi-chunk", "uploading");
    partialAtCancel = partialSize(launched.dataDir);
    // The locator only matches while the chip still says "uploading".
    await uploading.getByTestId("attachment-remove").click();
    appendsAtRemove = frames.appends;
    await expect(chips(page)).toHaveCount(0);
  } finally {
    process.kill(pid, "SIGCONT");
  }
  await expect.poll(() => partials(launched.dataDir), { timeout: UI_TIMEOUT_MS }).toEqual([]);
  await expect.poll(() => launched.output(), { timeout: UI_TIMEOUT_MS }).toMatch(DISCARD_LOG);
  expect(attachmentRows(launched.dataDir)).toHaveLength(1);
  expect(attachmentFiles(launched.dataDir)).toEqual([`${id}/${row!.id}.png`]);
  expect(launched.output()).not.toContain("committed: video");
  // The loop stopped: at most the one chunk already in flight at the click, never a commit.
  await page.waitForTimeout(CANCEL_SETTLE_MS);
  const appendsAfterSettle = frames.appends;
  expect(appendsAtRemove).toBeGreaterThan(0);
  expect(appendsAfterSettle - appendsAtRemove).toBeLessThanOrEqual(1);
  expect(appendsAfterSettle).toBeLessThan(CANCEL_UPLOAD_BYTES / UPLOAD_CHUNK_BYTES);
  expect(frames.commits).toBe(0);
  expect(partials(launched.dataDir)).toEqual([]);
  await screenshot(page, "attachment-multi-chunk", "cancelled");

  evidence("attachment-multi-chunk", {
    upload: { bytes: MULTI_CHUNK_BYTES, chunkBytes: UPLOAD_CHUNK_BYTES, chunks, sha256: sha12(big) },
    served: { status: served.status, bytes: served.body.length, sha256: sha12(served.body) },
    attachmentPathGrant: { ownThread: own.ok, otherThread: reasonOf(foreign) },
    cancel: {
      declaredBytes: CANCEL_UPLOAD_BYTES,
      partialBytesBeforeRemove: partialAtCancel,
      chunksTotal: CANCEL_UPLOAD_BYTES / UPLOAD_CHUNK_BYTES,
      appendsAtRemove,
      appendsAfterSettle,
      settleMs: CANCEL_SETTLE_MS,
      commitsSent: frames.commits,
      midUpload: partialAtCancel > 0 && partialAtCancel < CANCEL_UPLOAD_BYTES,
      partialsAfter: partials(launched.dataDir).length,
      rowsAfter: attachmentRows(launched.dataDir).length,
    },
  });
  expect(partialAtCancel).toBeGreaterThan(0);
  expect(partialAtCancel).toBeLessThan(CANCEL_UPLOAD_BYTES);
});

test("attachment-upload-limits", async () => {
  const { launched, page } = await chatWithProject();
  const calls: { step: string; tag: string; reason?: string }[] = [];
  const note = (step: string, exit: RpcDetailedExit) => {
    calls.push({ step, tag: exit.ok ? "Success" : exit.tag, reason: reasonOf(exit) });
    return exit;
  };

  // 1. A socket that closes mid-upload frees its slot and its partial file at once.
  const dropping = await rpcSession(page);
  const begun = note(
    "Begin 1000 B, then the socket closes after 500 B",
    await dropping.call("BeginAttachment", { name: "drop.png", mime: "image/png", size: DROP_DECLARED_BYTES }),
  );
  expect(begun.ok).toBe(true);
  const dropId = (begun as { value: { attachmentId: string } }).value.attachmentId;
  const half = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(DROP_SENT_BYTES - PNG_SIGNATURE.length)]);
  const appended = await dropping.call("AppendAttachmentChunk", {
    attachmentId: dropId,
    offset: 0,
    bytes: half.toString("base64"),
  });
  expect(appended.ok).toBe(true);
  expect(partials(launched.dataDir)).toEqual([`${PARTIAL_PREFIX}${dropId}`]);
  const partialBeforeClose = partialSize(launched.dataDir);
  dropping.close();
  await expect.poll(() => partials(launched.dataDir), { timeout: UI_TIMEOUT_MS }).toEqual([]);
  await expect.poll(() => launched.output(), { timeout: UI_TIMEOUT_MS }).toContain(DROP_LOG(1));

  // 2. Sixteen uploads in progress at once; the seventeenth is refused.
  const many = await rpcSession(page);
  for (let i = 1; i <= MAX_PENDING_UPLOADS + 1; i++) {
    const exit = await many.call("BeginAttachment", { name: `p${i}.png`, mime: "image/png", size: SMALL_DECLARED_BYTES });
    if (i > MAX_PENDING_UPLOADS || !exit.ok) note(`Begin #${i} with ${i - 1} in progress`, exit);
  }
  const pendingAtCap = partials(launched.dataDir).length;
  many.close();
  await expect.poll(() => launched.output(), { timeout: UI_TIMEOUT_MS }).toContain(DROP_LOG(MAX_PENDING_UPLOADS));
  await expect.poll(() => partials(launched.dataDir), { timeout: UI_TIMEOUT_MS }).toEqual([]);

  // 3. The in-progress byte total is a limit on uploads, not on this file: "too-many".
  const heavy = await rpcSession(page);
  const videosUnderCap = Math.floor(MAX_PENDING_UPLOAD_BYTES / VIDEO_MAX_BYTES);
  for (let i = 1; i <= videosUnderCap + 1; i++) {
    const exit = await heavy.call("BeginAttachment", { name: `v${i}.mp4`, mime: "video/mp4", size: VIDEO_MAX_BYTES });
    if (i > videosUnderCap || !exit.ok) note(`Begin 100 MiB video #${i} with ${i - 1} in progress`, exit);
  }
  heavy.close();
  await expect.poll(() => launched.output(), { timeout: UI_TIMEOUT_MS }).toContain(DROP_LOG(videosUnderCap));
  await expect.poll(() => partials(launched.dataDir), { timeout: UI_TIMEOUT_MS }).toEqual([]);

  evidence("attachment-upload-limits", {
    socketCloseDrop: { partialBytesBeforeClose: partialBeforeClose, partialsAfter: 0, log: DROP_LOG(1) },
    pendingCap: { limit: MAX_PENDING_UPLOADS, partialsAtCap: pendingAtCap },
    byteCap: { limitBytes: MAX_PENDING_UPLOAD_BYTES, videosAccepted: videosUnderCap },
    calls,
  });
  expect(partialBeforeClose).toBe(DROP_SENT_BYTES);
  expect(pendingAtCap).toBe(MAX_PENDING_UPLOADS);
  expect(calls.map((c) => c.tag)).toEqual(["Success", "AttachmentRejected", "AttachmentRejected"]);
  expect(calls.map((c) => c.reason)).toEqual([undefined, "too-many", "too-many"]);
  await screenshot(page, "attachment-upload-limits");
});

test("agent-media-reference-image", async () => {
  const { page, repo: cwd } = await chatWithProject();
  seedMediaRepo(cwd);
  await send(page, "media-ref");
  await completed(page);
  const shown = byPath(page, "shots/screen.png");
  await expect(shown).toHaveCount(1, { timeout: MEDIA_TIMEOUT_MS });
  await imageLoaded(shown);
  await expect(assistant(page).getByText("[Image blocked")).toHaveCount(0);
  await expect(shown).toHaveAttribute("alt", "ref shot");
  await screenshot(page, "agent-media-reference-image");
});
