import { expect, test } from "vite-plus/test";
import { asRestore, markPruned, wasClosedSilently } from "./restore-guard";

/* UI 6: a discarded half-loaded layout's removals never go on the "Reopen closed tab" stack. */

test("every removal inside asRestore counts as the restore's own, and only there", () => {
  expect(wasClosedSilently("p1")).toBe(false);
  const seen = asRestore(() => [wasClosedSilently("p1"), asRestore(() => wasClosedSilently("p2"))]);
  expect(seen).toEqual([true, true]);
  expect(wasClosedSilently("p1")).toBe(false);
});

test("a throw inside asRestore still ends the guard", () => {
  expect(() =>
    asRestore(() => {
      throw new Error("half-loaded");
    }),
  ).toThrow("half-loaded");
  expect(wasClosedSilently("p1")).toBe(false);
});

test("a pruned panel counts as silent until the end of the task", async () => {
  markPruned("p3");
  expect(wasClosedSilently("p3")).toBe(true);
  await Promise.resolve();
  expect(wasClosedSilently("p3")).toBe(false);
});
