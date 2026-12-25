/*
 * Where the voice sphere's dots are at a moment (Voice-mode*.dc.html). Pure; `voice-sphere.tsx`
 * draws them.
 */

export type VoiceSphereState = "listening" | "thinking" | "speaking" | "muted";

export interface VoiceDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
}

export const VOICE_DOTS = 640;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** Even points on a ball. */
const POINTS = Array.from({ length: VOICE_DOTS }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / VOICE_DOTS;
  const ring = Math.sqrt(1 - y * y);
  return { x: Math.cos(i * GOLDEN) * ring, y, z: Math.sin(i * GOLDEN) * ring };
});

/** How wide the ball is, how far its skin bulges, how fast it turns. */
const SHAPE: Readonly<Record<VoiceSphereState, { readonly radius: number; readonly bulge: number; readonly turn: number }>> = {
  listening: { radius: 68, bulge: 0.12, turn: 0.35 },
  speaking: { radius: 70, bulge: 0.15, turn: 0.45 },
  thinking: { radius: 58, bulge: 0.02, turn: 0.6 },
  muted: { radius: 58, bulge: 0.02, turn: 0.12 },
};
const QUIET_ALPHA = 0.12;
const QUIET_R = 0.75;

/** `level` (0 to 1): how loud the microphone hears; it swells the listening ball only. */
export const voiceDots = (state: VoiceSphereState, seconds: number, level: number): ReadonlyArray<VoiceDot> => {
  const { radius, bulge, turn } = SHAPE[state];
  const loud = state === "listening" ? level : state === "speaking" ? 0.35 + 0.35 * Math.abs(Math.sin(seconds * 3.1) * Math.sin(seconds * 1.3)) : 0;
  const a = seconds * turn;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  const band = Math.sin(seconds * 1.6) * 0.55;
  return POINTS.map((p) => {
    const x = p.x * cos + p.z * sin;
    const z = p.z * cos - p.x * sin;
    const wave = Math.sin(p.x * 3.1 + seconds * 1.7) * Math.sin(p.y * 2.7 - seconds * 1.1) + 0.5 * Math.sin(p.z * 4.3 + seconds * 2.3);
    const r = radius * (1 + loud * 0.12 + bulge * (0.6 + loud) * wave);
    const near = (z + 1) / 2;
    if (state === "thinking" || state === "muted") {
      const lit = state === "muted" ? 0.1 * near : Math.exp(-(((p.y - band - 0.25 * x) / 0.28) ** 2)) * near;
      return { x: x * r, y: p.y * r, r: QUIET_R + 0.75 * lit, alpha: QUIET_ALPHA + 0.85 * lit };
    }
    return { x: x * r, y: p.y * r, r: QUIET_R + 1.1 * near, alpha: QUIET_ALPHA + 0.85 * near * near };
  });
};
