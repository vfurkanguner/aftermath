import { describe, expect, test } from "vite-plus/test";
import { makeAutosave, type NoteDraft } from "./autosave";

/** A manual clock: timers fire only when the test says so. */
const manual = () => {
  const timers = new Map<number, () => void>();
  let next = 0;
  return {
    setTimer: (fn: () => void) => {
      next += 1;
      timers.set(next, fn);
      return next;
    },
    clearTimer: (h: unknown) => void timers.delete(h as number),
    fire: () => {
      const all = [...timers.values()];
      timers.clear();
      for (const fn of all) fn();
    },
    count: () => timers.size,
  };
};

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("note autosave", () => {
  test("debounces edits into one save of the latest text", async () => {
    const clock = manual();
    const saved: NoteDraft[] = [];
    const a = makeAutosave({ delayMs: 600, ...clock, save: async (d) => (saved.push(d), true) });
    a.edit({ title: "t", body: "a" });
    a.edit({ title: "t", body: "ab" });
    a.edit({ title: "t", body: "abc" });
    expect(a.status()).toBe("dirty");
    expect(clock.count()).toBe(1);
    clock.fire();
    await tick();
    await a.flush();
    expect(saved).toEqual([{ title: "t", body: "abc" }]);
    expect(a.status()).toBe("saved");
    expect(a.pending()).toBeNull();
  });

  test("flush saves at once (⌘S, leaving the note) and cancels the timer", async () => {
    const clock = manual();
    const saved: NoteDraft[] = [];
    const a = makeAutosave({ delayMs: 600, ...clock, save: async (d) => (saved.push(d), true) });
    a.edit({ title: "x", body: "1" });
    await a.flush();
    expect(saved).toEqual([{ title: "x", body: "1" }]);
    expect(clock.count()).toBe(0);
    // Nothing unsaved: no second save.
    await a.flush();
    expect(saved).toHaveLength(1);
  });

  test("an edit during a save goes in the next one, never concurrently", async () => {
    const clock = manual();
    const saved: string[] = [];
    let release: (() => void) | null = null;
    let active = 0;
    let most = 0;
    const a = makeAutosave({
      delayMs: 600,
      ...clock,
      save: (d) =>
        new Promise<boolean>((resolve) => {
          active += 1;
          most = Math.max(most, active);
          release = () => {
            active -= 1;
            saved.push(d.body);
            resolve(true);
          };
        }),
    });
    a.edit({ title: "", body: "first" });
    const f1 = a.flush();
    await tick();
    expect(a.status()).toBe("saving");
    a.edit({ title: "", body: "second" });
    const f2 = a.flush();
    release!();
    await tick();
    await tick();
    release!();
    await Promise.all([f1, f2]);
    expect(saved).toEqual(["first", "second"]);
    expect(most).toBe(1);
    expect(a.status()).toBe("saved");
  });

  test("a failed save keeps the text unsaved and the next flush retries it", async () => {
    const clock = manual();
    let fail = true;
    const saved: string[] = [];
    const a = makeAutosave({
      delayMs: 600,
      ...clock,
      save: async (d) => {
        if (fail) return false;
        saved.push(d.body);
        return true;
      },
    });
    a.edit({ title: "", body: "keep me" });
    await a.flush();
    expect(a.status()).toBe("failed");
    expect(a.pending()).toEqual({ title: "", body: "keep me" });
    fail = false;
    await a.flush();
    expect(saved).toEqual(["keep me"]);
    expect(a.status()).toBe("saved");
  });

  test("subscribers hear status changes", async () => {
    const clock = manual();
    const seen: string[] = [];
    const a = makeAutosave({ delayMs: 600, ...clock, save: async () => true });
    a.subscribe(() => seen.push(a.status()));
    a.edit({ title: "", body: "x" });
    await a.flush();
    expect(seen).toEqual(["dirty", "saving", "saved"]);
  });

  test("discard drops the unsaved text and stops its timer", async () => {
    const clock = manual();
    const saved: NoteDraft[] = [];
    const a = makeAutosave({ delayMs: 600, ...clock, save: async (d) => (saved.push(d), false) });
    a.edit({ title: "t", body: "stale" });
    await a.flush();
    expect(a.status()).toBe("failed");
    a.edit({ title: "t", body: "stale 2" });
    a.discard();
    expect(a.pending()).toBeNull();
    expect(a.status()).toBe("saved");
    expect(clock.count()).toBe(0);
    await a.flush();
    expect(saved).toEqual([{ title: "t", body: "stale" }]);
  });
});
