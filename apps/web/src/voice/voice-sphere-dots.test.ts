import { expect, test } from "vite-plus/test";
import { VOICE_DOTS, voiceDots, type VoiceSphereState } from "./voice-sphere-dots";

const STATES: ReadonlyArray<VoiceSphereState> = ["listening", "thinking", "speaking", "muted"];
const width = (state: VoiceSphereState, level: number) => Math.max(...voiceDots(state, 1, level).map((d) => Math.hypot(d.x, d.y)));

test("every state keeps its dots inside the drawing, whatever the moment", () => {
  for (const state of STATES) {
    for (let s = 0; s < 20; s += 0.7) {
      const dots = voiceDots(state, s, 1);
      expect(dots).toHaveLength(VOICE_DOTS);
      for (const d of dots) {
        expect(Math.abs(d.x) + d.r).toBeLessThan(120);
        expect(Math.abs(d.y) + d.r).toBeLessThan(110);
        expect(d.alpha).toBeGreaterThan(0);
        expect(d.alpha).toBeLessThanOrEqual(1);
      }
    }
  }
});

test("the ball grows with the voice only while it listens", () => {
  expect(width("listening", 1)).toBeGreaterThan(width("listening", 0));
  expect(width("thinking", 1)).toBe(width("thinking", 0));
});
