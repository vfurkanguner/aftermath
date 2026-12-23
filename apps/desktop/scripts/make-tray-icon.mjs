// Draws the menu bar images into assets/ (AFT-657): `node scripts/make-tray-icon.mjs`, from
// apps/desktop. The Aftermath mark (the arc, the horizon and the line below it: the svg of
// apps/landing/public/index.html), 16 pt at 1x and 2x, sampled straight into PNG: no dependency.
//   trayTemplate        black and alpha; macOS tints it for the menu bar
//   trayAttentionLight  the mark in black with an amber dot, for a light menu bar
//   trayAttentionDark   the same in white, for a dark one
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const POINTS = 16;
/** Samples per pixel side. */
const SAMPLES = 8;
const AMBER = [245, 158, 11];
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "assets");

/** The mark's box in the svg's units: x 252..772 (its horizon with round caps), centred on 16 pt. */
const UNITS = 520;
const X0 = 252;
const Y0 = 520 - UNITS / 2;

const toSegment = (x, y, x1, x2, y1) => Math.hypot(x - Math.min(Math.max(x, x1), x2), y - y1);
/** How opaque the mark is at (x, y), in the svg's units. */
const mark = (x, y) => {
  const r = Math.hypot(x - 512, y - 560);
  if (y <= 560 && Math.abs(r - 160) <= 24) return 1;
  if (toSegment(x, y, 276, 748, 560) <= 24) return 1;
  if (y <= 560 && r <= 72) return 1;
  return toSegment(x, y, 372, 652, 640) <= 20 ? 0.6 : 0;
};
/** The dot, top right, and the gap that keeps it apart from the mark (in points). */
const DOT = { x: 12.75, y: 3.25, r: 2.75, gap: 1 };

const pixels = (scale, color, dot) => {
  const size = POINTS * scale;
  const data = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let alpha = 0;
      const sum = [0, 0, 0];
      for (let s = 0; s < SAMPLES * SAMPLES; s += 1) {
        const x = (px + ((s % SAMPLES) + 0.5) / SAMPLES) / scale;
        const y = (py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES) / scale;
        const d = dot ? Math.hypot(x - DOT.x, y - DOT.y) : Infinity;
        const inDot = d <= DOT.r;
        const a = inDot ? 1 : d <= DOT.r + DOT.gap ? 0 : mark(X0 + (x / POINTS) * UNITS, Y0 + (y / POINTS) * UNITS);
        alpha += a;
        for (let c = 0; c < 3; c += 1) sum[c] += a * (inDot ? AMBER[c] : color[c]);
      }
      const at = (py * size + px) * 4;
      if (alpha === 0) continue;
      for (let c = 0; c < 3; c += 1) data[at + c] = Math.round(sum[c] / alpha);
      data[at + 3] = Math.round((alpha / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return { size, data };
};

const chunk = (type, body) => {
  const head = Buffer.from(type, "latin1");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, body])));
  return Buffer.concat([length, head, body, crc]);
};
const png = ({ size, data }) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const rows = [];
  for (let y = 0; y < size; y += 1) rows.push(Buffer.from([0]), data.subarray(y * size * 4, (y + 1) * size * 4));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

mkdirSync(out, { recursive: true });
for (const [name, color, dot] of [
  ["trayTemplate", [0, 0, 0], false],
  ["trayAttentionLight", [0, 0, 0], true],
  ["trayAttentionDark", [255, 255, 255], true],
]) {
  for (const scale of [1, 2]) writeFileSync(join(out, `${name}${scale === 1 ? "" : "@2x"}.png`), png(pixels(scale, color, dot)));
}
