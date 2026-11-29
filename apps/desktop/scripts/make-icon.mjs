// Renders build/icon.svg to build/icon.png (1024 px, transparent) and build/icon.icns.
// Run from apps/desktop with the installed Electron: `electron scripts/make-icon.mjs`.
// Electron renders the SVG offscreen (no extra dependency); iconutil makes the icns.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const SIZE = 1024;
/** iconutil's iconset: each point size at 1x and 2x. */
const ICONSET_SIZES = [16, 32, 128, 256, 512];
const here = dirname(fileURLToPath(import.meta.url));
const buildDir = join(here, "..", "build");
const svg = readFileSync(join(buildDir, "icon.svg"), "utf8");

app.dock?.hide();
// Not a top-level await: Electron holds `ready` until an ESM main module finishes evaluating.
app.whenReady().then(render);

async function render() {
const win = new BrowserWindow({
  width: SIZE,
  height: SIZE,
  show: false,
  transparent: true,
  frame: false,
  useContentSize: true,
  // Offscreen rendering hands over each frame (alpha kept) through the `paint` event.
  webPreferences: { offscreen: true, javascript: false },
});
const html = `<html><body style="margin:0;background:transparent">${svg}</body></html>`;
const painted = new Promise((resolve) => {
  win.webContents.on("paint", (_event, _dirty, frame) => {
    const { width } = frame.getSize();
    if (width >= SIZE && !frame.isEmpty()) resolve(frame);
  });
});
await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
const image = (await painted).resize({ width: SIZE, height: SIZE });
const png = join(buildDir, "icon.png");
writeFileSync(png, image.toPNG());

const work = mkdtempSync(join(tmpdir(), "aftermath-icon-"));
const iconset = join(work, "icon.iconset");
execFileSync("mkdir", [iconset]);
for (const size of ICONSET_SIZES) {
  for (const scale of [1, 2]) {
    const px = size * scale;
    const name = scale === 1 ? `icon_${size}x${size}.png` : `icon_${size}x${size}@2x.png`;
    execFileSync("sips", ["-z", String(px), String(px), png, "--out", join(iconset, name)], { stdio: "ignore" });
  }
}
execFileSync("iconutil", ["-c", "icns", iconset, "-o", join(buildDir, "icon.icns")]);
rmSync(work, { recursive: true, force: true });
console.log(`wrote ${png} and ${join(buildDir, "icon.icns")}`);
app.quit();
}
