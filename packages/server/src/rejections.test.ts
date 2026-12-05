import { expect, test } from "vite-plus/test";
import { describeRejection, logUnhandledRejections } from "./rejections.js";

/*
 * C1 §8: an unhandled rejection is logged and the server stays up. The listener is called
 * directly (the test runner keeps its own `unhandledRejection` listener, which would report a real
 * one as a failed test).
 */

test("an unhandled rejection is logged by name and stack, never its message, and the process goes on", () => {
  const before = new Set(process.listeners("unhandledRejection"));
  const lines: string[] = [];
  logUnhandledRejections((line) => lines.push(line));
  const added = process.listeners("unhandledRejection").filter((listener) => !before.has(listener));
  expect(added).toHaveLength(1);
  const listener = added[0] as (reason: unknown, promise: Promise<unknown>) => void;

  const error = new TypeError("token sk-secret-value");
  listener(error, Promise.resolve());
  listener("a plain string", Promise.resolve());

  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^\[server\] unhandled rejection: TypeError at /);
  expect(lines[0]).toContain("rejections.test.ts");
  expect(lines[0]).not.toContain("sk-secret-value");
  expect(lines[1]).toBe("[server] unhandled rejection: string");

  // Installed once: a second call adds nothing.
  logUnhandledRejections((line) => lines.push(line));
  expect(process.listeners("unhandledRejection").filter((l) => !before.has(l))).toHaveLength(1);
  process.off("unhandledRejection", listener);
});

test("a rejection without stack frames is named alone", () => {
  const error = new RangeError("x");
  error.stack = "RangeError: x";
  expect(describeRejection(error)).toBe("RangeError");
  expect(describeRejection(null)).toBe("null");
});
