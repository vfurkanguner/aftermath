import { describe, expect, it } from "vite-plus/test";
import { makeTimeSignal, TIME_SIGNAL_EVERY_MS, timeSignalDue, timeSignalText } from "./time-signal.js";

const MIN = 60_000;

describe("timeSignalText", () => {
  it("says the minutes used, the limit and the minutes left", () => {
    expect(timeSignalText({ elapsedMs: 12 * MIN, limitMs: 90 * MIN })).toBe(
      "Time: 12 of 90 min used in this run, 78 min left. At the limit the run is stopped; work you committed and your progress note carry over to the next run.",
    );
  });

  it("never says less than nothing left", () => {
    expect(timeSignalText({ elapsedMs: 95 * MIN, limitMs: 90 * MIN })).toContain("95 of 90 min used in this run, 0 min left");
  });
});

describe("timeSignalDue", () => {
  const limitMs = 100 * MIN;
  it("is due the first time", () => {
    expect(timeSignalDue({ elapsedMs: 0, limitMs, lastShownMs: null })).toBe(true);
  });
  it("repeats every few minutes, not sooner", () => {
    expect(timeSignalDue({ elapsedMs: 10 * MIN, limitMs, lastShownMs: 6 * MIN })).toBe(false);
    expect(timeSignalDue({ elapsedMs: 6 * MIN + TIME_SIGNAL_EVERY_MS, limitMs, lastShownMs: 6 * MIN })).toBe(true);
  });
  it("is due at once when the turn crosses three quarters or nine tenths of its limit", () => {
    expect(timeSignalDue({ elapsedMs: 75 * MIN, limitMs, lastShownMs: 74 * MIN })).toBe(true);
    expect(timeSignalDue({ elapsedMs: 76 * MIN, limitMs, lastShownMs: 75 * MIN })).toBe(false);
    expect(timeSignalDue({ elapsedMs: 90 * MIN, limitMs, lastShownMs: 89 * MIN })).toBe(true);
  });
});

describe("makeTimeSignal", () => {
  it("shows on a turn's first tool call, then only when due, and starts over on a new turn", () => {
    const next = makeTimeSignal();
    expect(next("t1", 1 * MIN, 60 * MIN)).toContain("1 of 60 min");
    expect(next("t1", 2 * MIN, 60 * MIN)).toBeNull();
    expect(next("t1", 6 * MIN, 60 * MIN)).toContain("6 of 60 min");
    expect(next("t2", 0, 60 * MIN)).toContain("0 of 60 min");
  });
  it("shows nothing without a positive limit", () => {
    expect(makeTimeSignal()("t1", MIN, 0)).toBeNull();
  });
});
