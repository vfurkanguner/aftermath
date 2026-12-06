import { expect, test } from "vite-plus/test";
import { testMergeQueueOf } from "./config.js";

/** C3: the e2e switch that keeps the merge queue's worker off for specs written before it. */

test("a real launch (no switch) runs the worker", () => {
  expect(testMergeQueueOf(undefined, undefined)).toBeUndefined();
});

test("an e2e launch (pipeline default off) keeps it off unless the spec asks for it", () => {
  expect(testMergeQueueOf(undefined, "off")).toBe(false);
  expect(testMergeQueueOf("", "off")).toBe(false);
  expect(testMergeQueueOf("on", "off")).toBeUndefined();
});

test("AFTERMATH_TEST_MERGE_QUEUE=off keeps it off whatever the pipeline default", () => {
  expect(testMergeQueueOf("off", undefined)).toBe(false);
  expect(testMergeQueueOf("off", "on")).toBe(false);
  expect(testMergeQueueOf(undefined, "on")).toBeUndefined();
});
