/*
 * The microphone's samples into what the recogniser takes: signed 16-bit PCM, mono, 16 kHz, in
 * ~100 ms chunks. Pure, so it is unit-tested; the capture itself is `recorder.ts`.
 */

export const TARGET_RATE = 16_000;
/** 100 ms at 16 kHz: small enough that the text keeps up, few enough IPC messages. */
export const CHUNK_SAMPLES = 1_600;
/** The level meter's floor: quieter than this shows as silence. */
const FLOOR_DB = -60;

/** Float samples (-1…1) into Int16, clamped. */
export const toInt16 = (samples: Float32Array): Int16Array => {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
};

/**
 * Linear resampling from `fromRate` to `toRate`. Only used when the audio context did not open at
 * 16 kHz itself (Chromium normally resamples for us); dictation needs no better filter than this.
 */
export const resample = (input: Float32Array, fromRate: number, toRate: number): Float32Array => {
  if (fromRate === toRate || input.length === 0) return input;
  const outLength = Math.max(1, Math.floor((input.length * toRate) / fromRate));
  const out = new Float32Array(outLength);
  const step = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const at = i * step;
    const left = Math.floor(at);
    const right = Math.min(left + 1, input.length - 1);
    const t = at - left;
    out[i] = (input[left] ?? 0) * (1 - t) + (input[right] ?? 0) * t;
  }
  return out;
};

/** How loud `samples` are, 0 (silence, below -60 dBFS) to 1 (full scale), for the level meter. */
export const levelOf = (samples: Float32Array): number => {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB));
};

/** Collects Int16 samples and hands them on in whole chunks of `size`, as little-endian bytes. */
export class ChunkBuffer {
  private buffer: Int16Array;
  private filled = 0;

  constructor(
    private readonly onChunk: (bytes: Uint8Array) => void,
    private readonly size = CHUNK_SAMPLES,
  ) {
    this.buffer = new Int16Array(size);
  }

  push(samples: Int16Array): void {
    let at = 0;
    while (at < samples.length) {
      const take = Math.min(this.size - this.filled, samples.length - at);
      this.buffer.set(samples.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === this.size) this.emit();
    }
  }

  /** Hands on what is left (the last words before a stop), if anything. */
  flush(): void {
    if (this.filled > 0) this.emit();
  }

  private emit(): void {
    const chunk = this.buffer.slice(0, this.filled);
    this.filled = 0;
    // Int16Array is the platform's byte order; every Mac Aftermath runs on is little-endian.
    this.onChunk(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
}
