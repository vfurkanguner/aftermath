import { describe, expect, it } from "vite-plus/test";
import { encodeQr, formatBits, renderQr, rsRemainder } from "./qr.js";

describe("qr", () => {
  it("computes Reed-Solomon codewords (the HELLO WORLD 1-M example)", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(rsRemainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it("computes the level M format bits", () => {
    expect(formatBits(0).toString(2).padStart(15, "0")).toBe("101010000010010");
    expect(formatBits(5).toString(2).padStart(15, "0")).toBe("100000011001110");
    expect(formatBits(7).toString(2).padStart(15, "0")).toBe("100101010100000");
  });

  it("matches a reference encoder module for module (qrcode-generator 1.4.4, \"hi\", 1-M, mask 2)", () => {
    const reference = [
      "111111100111101111111", "100000100110101000001", "101110101101101011101", "101110101100101011101", "101110101001101011101",
      "100000101100101000001", "111111101010101111111", "000000001011100000000", "101111100000101111100", "011101010010100100001",
      "001100110101010011110", "111010000100000110100", "111010100001010010101", "000000001001111001001", "111111100010101100010",
      "100000101111111001001", "101110101000100100100", "101110101110100100100", "101110101001010011100", "100000100110000110100",
      "111111101011010011110",
    ];
    expect(encodeQr("hi", 2).modules.map((row) => row.map((d) => (d ? "1" : "0")).join(""))).toEqual(reference);
  });

  it("picks the smallest version that holds the text, with finder patterns in three corners", () => {
    const small = encodeQr("hi");
    expect(small.version).toBe(1);
    expect(small.size).toBe(21);
    const link = `aftermath://server?h=${"a".repeat(26)}&k=${"B".repeat(43)}&a=box.example.com&p=443&c=ABCDEFGH`;
    const qr = encodeQr(link);
    expect(qr.size).toBe(qr.version * 4 + 17);
    for (const [x, y] of [
      [0, 0],
      [qr.size - 7, 0],
      [0, qr.size - 7],
    ] as const) {
      // A finder's dark 7×7 ring and its light inner ring.
      expect(qr.modules[y]![x]).toBe(true);
      expect(qr.modules[y + 6]![x + 6]).toBe(true);
      expect(qr.modules[y + 1]![x + 1]).toBe(false);
      expect(qr.modules[y + 3]![x + 3]).toBe(true);
    }
    // The dark module next to the bottom-left format bits.
    expect(qr.modules[qr.size - 8]![8]).toBe(true);
  });

  it("renders two module rows per line, black on white, with a quiet zone", () => {
    const qr = encodeQr("hi");
    const lines = renderQr(qr).split("\n");
    expect(lines).toHaveLength(Math.ceil((qr.size + 8) / 2));
    expect(lines[0]).toContain("\x1b[30;47m");
    expect(lines[0]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(" ".repeat(qr.size + 8));
  });

  it("refuses a text too long for any version", () => {
    expect(() => encodeQr("x".repeat(3000))).toThrow(/too long/);
  });
});
