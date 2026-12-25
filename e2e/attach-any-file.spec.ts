import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { attachmentRows, dropFiles, pasteFiles, sha12 } from "./helpers/media";
import { rawRpc } from "./helpers/observe";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Attach any file (owner request 2026-12-10): a PDF goes to the agent as a document block, a JSON
 * file inlined, a large log and a zip as paths; pick, drag-drop and paste all take any file; chips
 * show the kind and can be removed; a secret in an inlined file warns before the send; the caps
 * are the owner's (Settings); sent files render as file cards. The scripted agent's
 * `see-attachments` names each attachment's delivery (`as:document|inline|path`).
 */

const { screenshot, evidence, record, writeReport } = createReporter("attach-any-file");

const UI_TIMEOUT_MS = 10_000;
const TEXT_INLINE_MAX = 2_097_152;

let apps: Launched[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

async function chatWithProject(): Promise<{ launched: Launched; page: Page }> {
  const launched = await launchChat();
  apps.push(launched);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  return { launched, page: launched.page };
}

/** A small, valid two-page PDF: page objects the server counts, so it goes as a document. */
const pdfBytes = (pages = 2): Buffer =>
  Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
      `2 0 obj << /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ")}] /Count ${pages} >> endobj\n` +
      Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\n`).join("") +
      "trailer << /Root 1 0 R >>\n%%EOF\n",
    "latin1",
  );
const JSON_BYTES = Buffer.from('{\n  "hello": "world",\n  "items": [1, 2, 3]\n}\n');
/** Past the default inline cap: handed over as a path. */
const BIG_LOG = Buffer.from("2026-12-10T12:00:00Z INFO request served in 12ms\n".repeat(Math.ceil((TEXT_INLINE_MAX + 4096) / 48)));
/** A zip's local-file header: sniffed as application/zip, a file. */
const ZIP_BYTES = Buffer.concat([Buffer.from("504b0304140000000000", "hex"), Buffer.alloc(64)]);
/** A fake key the server's secret scanner recognises; never a real one. */
const SECRET_ENV = Buffer.from(`ANTHROPIC_API_KEY=sk-ant-api03-${"x".repeat(93)}AA\n`);

const chips = (page: Page) => page.getByTestId("attachment-chip");
const readyChips = (page: Page) => page.locator('[data-testid="attachment-chip"][data-state="ready"]');
const assistant = (page: Page) => page.getByTestId("message-assistant").last();
const lastTurn = (page: Page) => page.locator("[data-turn-state]").last();

async function completed(page: Page): Promise<void> {
  await expect(lastTurn(page)).toHaveAttribute("data-turn-state", "completed", { timeout: UI_TIMEOUT_MS });
}

async function attach(page: Page, files: { name: string; bytes: Buffer; mime: string }[]): Promise<void> {
  await page.getByTestId("attach-input").setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: f.bytes })));
}

const line = (name: string, mime: string, bytes: Buffer, as: string): string =>
  `${name} ${mime} ${bytes.length}B sha256:${sha12(bytes)} as:${as}`;

test("attach-pdf-json-log-zip", async () => {
  const { launched, page } = await chatWithProject();
  // The picker takes any file: no `accept` filter.
  expect(await page.getByTestId("attach-input").getAttribute("accept")).toBeNull();
  await attach(page, [
    { name: "spec.pdf", bytes: pdfBytes(), mime: "application/pdf" },
    { name: "data.json", bytes: JSON_BYTES, mime: "application/json" },
    { name: "server.log", bytes: BIG_LOG, mime: "" },
    { name: "bundle.zip", bytes: ZIP_BYTES, mime: "application/zip" },
  ]);
  await expect(readyChips(page)).toHaveCount(4, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("[File #1] [File #2] [File #3] [File #4] ");
  const kinds = await chips(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")));
  expect(kinds).toEqual(["pdf", "text", "text", "file"]);
  const icons = await chips(page).getByTestId("attachment-icon").evaluateAll((els) => els.map((el) => el.getAttribute("data-icon")));
  expect(icons).toEqual(["filePdf", "fileData", "fileText", "fileZip"]);
  await screenshot(page, "attach-pdf-json-log-zip", "chips");

  await send(page, "see-attachments");
  await expect(assistant(page)).toHaveText(
    `Received ${[
      line("spec.pdf", "application/pdf", pdfBytes(), "document"),
      line("data.json", "application/json", JSON_BYTES, "inline"),
      line("server.log", "text/plain", BIG_LOG, "path"),
      line("bundle.zip", "application/zip", ZIP_BYTES, "path"),
    ].join("; ")}.`,
    { timeout: UI_TIMEOUT_MS },
  );
  await completed(page);

  // The transcript: one file card per attachment, in order, with its kind and size.
  const cards = page.getByTestId("message-file");
  await expect(cards).toHaveCount(4);
  expect(await cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")))).toEqual(["pdf", "text", "text", "file"]);
  await expect(cards.nth(1).getByTestId("message-file-name")).toHaveText("data.json");
  // A text file's quick preview comes from the server's stored copy.
  await cards.nth(1).getByTestId("message-file-preview").click();
  await expect(cards.nth(1).getByTestId("message-file-preview-text")).toContainText('"hello": "world"', { timeout: UI_TIMEOUT_MS });
  // Open and Show in Finder reach the host (suppressed in a hidden e2e run) without an error.
  const attachmentId = attachmentRows(launched.dataDir).find((r) => r.mime === "application/zip")?.id;
  expect(attachmentId).toBeTruthy();
  expect((await rawRpc(page, "OpenAttachment", { attachmentId, reveal: true })).ok).toBe(true);
  expect((await rawRpc(page, "PreviewAttachment", { attachmentId })).ok).toBe(false);
  await screenshot(page, "attach-pdf-json-log-zip", "sent");
  evidence("attach-pdf-json-log-zip", {
    kinds,
    icons,
    stored: attachmentRows(launched.dataDir).map((r) => ({ kind: r.kind, mime: r.mime, size: r.size })),
  });
});

test("drop-and-paste-any-file", async () => {
  const { page } = await chatWithProject();
  await dropFiles(page, "composer", [{ name: "table.csv", bytes: Buffer.from("a,b\n1,2\n"), mime: "text/csv" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await pasteFiles(page, "composer-input", [{ name: "notes.md", bytes: Buffer.from("# Notes\n"), mime: "text/markdown" }]);
  await expect(readyChips(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await expect(page.getByTestId("composer-input")).toHaveValue("[File #1] [File #2] ");
  await screenshot(page, "drop-and-paste-any-file", "chips");
  // Removing a chip takes its tag out of the text.
  await chips(page).first().getByTestId("attachment-remove").click();
  await expect(chips(page)).toHaveCount(1);
  await expect(page.getByTestId("composer-input")).toHaveValue("[File #2] ");
  await send(page, "see-attachments");
  await expect(assistant(page)).toHaveText(`Received ${line("notes.md", "text/markdown", Buffer.from("# Notes\n"), "inline")}.`, {
    timeout: UI_TIMEOUT_MS,
  });
  await completed(page);
});

test("attachment-secret-warns-before-send", async () => {
  const { page } = await chatWithProject();
  await attach(page, [{ name: ".env", bytes: SECRET_ENV, mime: "" }]);
  const chip = readyChips(page);
  await expect(chip).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  await expect(chip).toHaveAttribute("data-secret", "true");
  await page.getByTestId("composer-input").fill("see-attachments");
  await page.getByTestId("composer-send").click();
  // The first send only warns: nothing leaves, the chip and the text stay.
  const notice = page.getByTestId("attachment-secret-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(".env looks like it holds a secret");
  await expect(notice).not.toContainText("x".repeat(20));
  await expect(page.getByTestId("message-user")).toHaveCount(0);
  await screenshot(page, "attachment-secret-warns-before-send", "warned");
  // The second sends it anyway.
  await page.getByTestId("composer-send").click();
  await expect(assistant(page)).toContainText(".env text/plain", { timeout: UI_TIMEOUT_MS });
  await completed(page);
});

test("attachment-secret-send-anyway", async () => {
  const { page } = await chatWithProject();
  await attach(page, [{ name: ".env", bytes: SECRET_ENV, mime: "" }]);
  await expect(readyChips(page)).toHaveAttribute("data-secret", "true", { timeout: UI_TIMEOUT_MS });
  // Said on the file itself: the first send goes.
  await page.getByTestId("attachment-send-anyway").click();
  await expect(readyChips(page)).not.toHaveAttribute("data-secret", "true");
  await page.getByTestId("composer-input").fill("see-attachments");
  await page.getByTestId("composer-send").click();
  await expect(assistant(page)).toContainText(".env text/plain", { timeout: UI_TIMEOUT_MS });
});

test("attachment-caps-from-settings", async () => {
  const { page } = await chatWithProject();
  const set = await rawRpc(page, "UpdateSettings", { attachments: { pdfMaxBytes: 1024, textInlineMaxBytes: 2_097_152, fileMaxBytes: 104_857_600 } });
  expect(set.ok).toBe(true);
  await attach(page, [{ name: "big.pdf", bytes: Buffer.concat([pdfBytes(), Buffer.alloc(2048, 0x20)]), mime: "application/pdf" }]);
  const chip = chips(page);
  await expect(chip).toHaveAttribute("data-state", "error", { timeout: UI_TIMEOUT_MS });
  await expect(chip.getByTestId("attachment-error")).toHaveText("Too large, 1 KB at most");
  await expect(page.getByTestId("composer-send")).toBeDisabled();
  await screenshot(page, "attachment-caps-from-settings", "error-chip");
  await chip.getByTestId("attachment-remove").click();
  await expect(chips(page)).toHaveCount(0);
});

const THEMES: ReadonlyArray<{ id: string; light: boolean }> = [
  { id: "graphite", light: false },
  { id: "onyx", light: false },
  { id: "charcoal", light: false },
  { id: "stone", light: false },
  { id: "midnight", light: false },
  { id: "ember", light: false },
  { id: "forest", light: false },
  { id: "daylight", light: true },
  { id: "mist", light: true },
  { id: "sage", light: true },
];

test("file-chips-and-cards-themes", async () => {
  const { page } = await chatWithProject();
  await attach(page, [
    { name: "spec.pdf", bytes: pdfBytes(), mime: "application/pdf" },
    { name: "data.json", bytes: JSON_BYTES, mime: "application/json" },
  ]);
  await expect(readyChips(page)).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await send(page, "see-attachments");
  await completed(page);
  await attach(page, [{ name: "bundle.zip", bytes: ZIP_BYTES, mime: "application/zip" }]);
  await expect(readyChips(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const results: { theme: string; card: number; chip: number }[] = [];
  for (const theme of THEMES) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t.id;
      document.documentElement.dataset.scheme = t.light ? "light" : "dark";
    }, theme);
    // The name's contrast on its own surface, as the renderer resolves both colours.
    const ratio = (selector: string) =>
      page.evaluate((sel) => {
        const el = document.querySelector<HTMLElement>(sel);
        if (el === null) return 0;
        const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        canvas.canvas.width = 1;
        canvas.canvas.height = 1;
        const rgb = (color: string): [number, number, number] => {
          canvas.clearRect(0, 0, 1, 1);
          canvas.fillStyle = "#000";
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
          return [r!, g!, b!];
        };
        let bgEl: HTMLElement | null = el;
        let bg = "rgba(0, 0, 0, 0)";
        while (bgEl !== null && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
          bg = getComputedStyle(bgEl).backgroundColor;
          bgEl = bgEl.parentElement;
        }
        const lum = ([r, g, b]: [number, number, number]) =>
          [r, g, b]
            .map((v) => v / 255)
            .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
            .reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        const [hi, lo] = [lum(rgb(getComputedStyle(el).color)), lum(rgb(bg))].sort((a, b) => b - a);
        return (hi! + 0.05) / (lo! + 0.05);
      }, selector);
    const card = await ratio('[data-testid="message-file-name"]');
    const chip = await ratio('[data-testid="attachment-chip"] [title="bundle.zip"]');
    results.push({ theme: theme.id, card, chip });
    await screenshot(page, "file-chips-and-cards-themes", theme.id);
  }
  evidence("file-chips-and-cards-themes", results);
  for (const r of results) {
    expect(r.card, `${r.theme} file card name`).toBeGreaterThanOrEqual(4.5);
    expect(r.chip, `${r.theme} chip name`).toBeGreaterThanOrEqual(4.5);
  }
});
