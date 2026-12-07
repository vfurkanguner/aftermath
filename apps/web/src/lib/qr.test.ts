import { expect, test } from "vite-plus/test";
import { encodeQr, qrPath } from "./qr";

/*
 * The "Pair a phone" QR encoder (iPhone spec §5.1). Its output was checked once against an
 * independent decoder (jsQR 1.4.0: 6 payloads up to 1.5 KB × every mask, all decoded); these
 * tests pin the structure a reader depends on: size per version, finder and timing patterns, the
 * dark module, and format information that decodes to level M with the chosen mask.
 */

const PAIR_URL =
  "aftermath://pair?v=2&h=mazpxkyvryu5uz6u2yjn45woqy&k=zCuvxDh1GXGpWNBQnT0bqnb2SUx5T0Cnb6Z2ldddhBg&n=Studio+%C2%B7+Mac&a=192.168.1.20%3A52345%2C100.101.102.103%3A52345%2Cstudio.tail1234.ts.net%3A52345&t=N8ypalw96WeBPyFoB4vw8A";

const finderAt = (m: boolean[][], x0: number, y0: number) => {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      expect(m[y0 + dy]![x0 + dx], `finder (${x0},${y0}) +${dx},${dy}`).toBe(ring !== 2);
    }
  }
};

/** The 15 format bits around the top-left finder, unmasked, as (ecl, mask); null if not a codeword. */
const readFormat = (m: boolean[][]): { ecl: number; mask: number } | null => {
  const bits: boolean[] = [];
  for (let i = 0; i <= 5; i++) bits.push(m[i]![8]!);
  bits.push(m[7]![8]!, m[8]![8]!, m[8]![7]!);
  for (let i = 9; i < 15; i++) bits.push(m[8]![14 - i]!);
  const word = bits.reduce((acc, b, i) => acc | ((b ? 1 : 0) << i), 0) ^ 0x5412;
  const data = word >>> 10;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) === word ? { ecl: data >>> 3, mask: data & 7 } : null;
};

test("sizes follow the version the text needs (byte mode, level M)", () => {
  expect(encodeQr("hi").length).toBe(21);
  expect(encodeQr("x".repeat(40)).length).toBe(29);
  expect(encodeQr(PAIR_URL).length).toBe(61);
  expect(() => encodeQr("x".repeat(3000))).toThrow();
});

test("finder, timing, dark module and format information are where a reader looks", () => {
  for (const text of ["hi", PAIR_URL]) {
    const m = encodeQr(text);
    const n = m.length;
    finderAt(m, 0, 0);
    finderAt(m, n - 7, 0);
    finderAt(m, 0, n - 7);
    for (let i = 8; i < n - 8; i++) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    expect(m[n - 8]![8]).toBe(true);
    const format = readFormat(m);
    expect(format?.ecl).toBe(0);
    for (let mask = 0; mask < 8; mask++) expect(readFormat(encodeQr(text, mask))).toEqual({ ecl: 0, mask });
  }
});

test("the SVG path draws one square per dark module, offset by the quiet zone", () => {
  const m = encodeQr("hi");
  const dark = m.flat().filter(Boolean).length;
  const path = qrPath(m, 4);
  expect(path.match(/M/g)?.length).toBe(dark);
  expect(path.startsWith("M4 4h1v1h-1z")).toBe(true);
});
