import type { Machine } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { lookOf, startLookOf } from "./cloud-look";

const host = (cloud: Record<string, unknown>, lastSeenAt: string | null = "2026-12-30T00:00:00Z") => ({ id: "h", kind: "cloud", name: "Trial", lastSeenAt, cloud: { limitsReached: [], ...cloud } }) as unknown as Machine;

describe("a cloud machine's card", () => {
  test("shows a machine that is not up, by why", () => {
    expect(lookOf(host({ state: "asleep" }))).toBe("asleep");
    expect(lookOf(host({ state: "asleep", held: "hours" }))).toBe("hours");
    expect(lookOf(host({ state: "asleep", held: "package" }))).toBe("package");
    expect(lookOf(host({ state: "waking" }))).toBe("waking");
    expect(lookOf(host({ state: "waking" }, null))).toBe("setup");
    expect(lookOf(host({ state: "wake_failed" }))).toBe("wake-failed");
    expect(lookOf(host({ state: "failed" }))).toBe("failed");
  });

  test("shows none for one that is up, held or not, is removed, or is no cloud host", () => {
    for (const state of ["running", "removing"]) expect(lookOf(host({ state, held: "hours" }))).toBeNull();
    expect(lookOf({ id: "m", kind: "mac" } as unknown as Machine)).toBeNull();
    expect(lookOf(null)).toBeNull();
  });

  test("a thread that starts there waits for it to wake, unless something holds it", () => {
    for (const m of [null, host({ state: "asleep" }), host({ state: "running" })]) expect(startLookOf(m)).toBe("waking");
    expect(startLookOf(host({ state: "waking" }, null))).toBe("setup");
    expect(startLookOf(host({ state: "asleep", held: "hours" }))).toBe("hours");
    expect(startLookOf(host({ state: "wake_failed" }))).toBe("wake-failed");
  });
});
