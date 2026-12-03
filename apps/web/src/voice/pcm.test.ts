import { describe, expect, test } from "vite-plus/test";
import { ChunkBuffer, levelOf, resample, toInt16 } from "./pcm";

describe("toInt16", () => {
  test("scales and clamps to the Int16 range", () => {
    expect([...toInt16(new Float32Array([0, 1, -1, 2, -2, 0.5]))]).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
  });
});

describe("resample", () => {
  test("the same rate is untouched", () => {
    const input = new Float32Array([0.1, 0.2]);
    expect(resample(input, 16_000, 16_000)).toBe(input);
  });

  test("48 kHz to 16 kHz keeps a third of the frames and the shape of a ramp", () => {
    const input = Float32Array.from({ length: 48 }, (_, i) => i / 48);
    const out = resample(input, 48_000, 16_000);
    expect(out.length).toBe(16);
    expect(out[0]).toBeCloseTo(0);
    expect(out[8]).toBeCloseTo(24 / 48);
    for (let i = 1; i < out.length; i++) expect(out[i]!).toBeGreaterThan(out[i - 1]!);
  });
});

describe("levelOf", () => {
  test("silence is 0, full scale is 1, a quiet signal sits between", () => {
    expect(levelOf(new Float32Array(160))).toBe(0);
    expect(levelOf(new Float32Array(160).fill(1))).toBeCloseTo(1);
    const quiet = levelOf(new Float32Array(160).fill(0.01)); // -40 dBFS
    expect(quiet).toBeCloseTo(1 / 3, 2);
    expect(levelOf(new Float32Array(0))).toBe(0);
  });
});

describe("ChunkBuffer", () => {
  test("hands on whole chunks as little-endian bytes, and the rest on flush", () => {
    const chunks: Uint8Array[] = [];
    const buffer = new ChunkBuffer((c) => chunks.push(c), 4);
    buffer.push(Int16Array.from([1, 2, 3]));
    expect(chunks).toHaveLength(0);
    buffer.push(Int16Array.from([4, 5, 6, 7, 8, 9]));
    expect(chunks).toHaveLength(2);
    expect([...new Int16Array(chunks[0]!.buffer.slice(chunks[0]!.byteOffset, chunks[0]!.byteOffset + chunks[0]!.byteLength))]).toEqual([1, 2, 3, 4]);
    expect([...chunks[1]!.subarray(0, 2)]).toEqual([5, 0]); // little-endian 5
    buffer.flush();
    expect(chunks).toHaveLength(3);
    expect(chunks[2]!.byteLength).toBe(2);
    buffer.flush();
    expect(chunks).toHaveLength(3);
  });
});
