import { describe, expect, test } from "vite-plus/test";
import {
  autoSendDelay,
  COUNTDOWN_MS,
  type Endpointer,
  endpointLevel,
  endpointStatus,
  endpointStop,
  endpointText,
  newEndpointer,
  VOICE_MIN_MS,
} from "./auto-send";

const DELAY = 3_500;

/** `ms` of microphone at `level`, in 20 ms chunks from `from`. */
const levels = (e: Endpointer, from: number, ms: number, level: number): Endpointer => {
  let next = e;
  for (let t = from; t <= from + ms; t += 20) next = endpointLevel(next, level, t);
  return next;
};

describe("endpointStatus", () => {
  test("silence before anyone speaks never sends", () => {
    let e = newEndpointer(0);
    e = levels(e, 0, 10_000, 0.02);
    expect(endpointStatus(e, 10_000, DELAY).kind).toBe("quiet");
    // Whitespace is no speech either.
    e = endpointText(e, "   ", 10_000);
    expect(endpointStatus(e, 20_000, DELAY).kind).toBe("quiet");
  });

  test("after text and a quiet microphone: a countdown for the last 1.5 s, then due", () => {
    let e = endpointText(newEndpointer(0), "devam et", 1_000);
    e = levels(e, 1_000, 1_500, 0.02);
    expect(endpointStatus(e, 2_500, DELAY).kind).toBe("quiet");
    const at = 1_000 + DELAY - COUNTDOWN_MS + 100;
    const counting = endpointStatus(e, at, DELAY);
    expect(counting).toEqual({ kind: "countdown", remainingMs: COUNTDOWN_MS - 100 });
    expect(endpointStatus(e, 1_000 + DELAY, DELAY).kind).toBe("due");
  });

  test("new text starts the silence over; the same text again does not", () => {
    let e = endpointText(newEndpointer(0), "devam", 0);
    e = endpointText(e, "devam", 3_000);
    expect(endpointStatus(e, DELAY, DELAY).kind).toBe("due");
    e = endpointText(e, "devam et", 3_000);
    expect(endpointStatus(e, DELAY, DELAY).kind).toBe("quiet");
    expect(endpointStatus(e, 3_000 + DELAY, DELAY).kind).toBe("due");
  });

  test("sustained voice starts it over; a short click or beep does not", () => {
    let e = endpointText(newEndpointer(0), "devam et", 0);
    e = levels(e, 0, 2_000, 0.02);
    // A 20 ms beep twice a second (Chromium's fake microphone), a cough.
    for (let t = 2_000; t < 3_400; t += 500) {
      e = endpointLevel(e, 0.9, t);
      e = endpointLevel(e, 0.9, t + 20);
      e = levels(e, t + 40, 400, 0.02);
    }
    expect(endpointStatus(e, DELAY, DELAY).kind).toBe("due");
    // Speech: loud for longer than VOICE_MIN_MS.
    e = levels(e, 3_400, VOICE_MIN_MS + 40, 0.7);
    expect(endpointStatus(e, DELAY, DELAY).kind).toBe("quiet");
    expect(endpointStatus(e, 3_400 + VOICE_MIN_MS + 40 + DELAY, DELAY).kind).toBe("due");
  });

  test("a steady noisy room becomes the floor: it doesn't hold the send back for ever", () => {
    let e = endpointText(newEndpointer(0), "devam et", 0);
    // A loud fan, never quiet.
    e = levels(e, 0, 20_000, 0.45);
    expect(endpointStatus(e, 20_000 + DELAY, DELAY).kind).toBe("due");
  });

  test("Esc during the countdown stops auto-send for this dictation", () => {
    let e = endpointText(newEndpointer(0), "devam et", 0);
    expect(endpointStatus(e, DELAY - 500, DELAY).kind).toBe("countdown");
    e = endpointStop(e);
    expect(endpointStatus(e, DELAY * 3, DELAY).kind).toBe("off");
    e = endpointText(e, "devam et lütfen", DELAY * 3);
    expect(endpointStatus(e, DELAY * 6, DELAY).kind).toBe("off");
  });

  test("Off never sends", () => {
    const e = endpointText(newEndpointer(0), "devam et", 0);
    expect(endpointStatus(e, 60_000, null).kind).toBe("off");
  });
});

describe("autoSendDelay", () => {
  test("only a tapped dictation auto-sends; a held key and a command never do", () => {
    expect(autoSendDelay(3_500, "dictate", "toggle")).toBe(3_500);
    expect(autoSendDelay(3_500, "dictate", "hold")).toBeNull();
    expect(autoSendDelay(3_500, "command", "toggle")).toBeNull();
    expect(autoSendDelay(null, "dictate", "toggle")).toBeNull();
  });
});
