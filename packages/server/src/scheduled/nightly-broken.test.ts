import { describe, expect, it } from "vite-plus/test";
import {
  NIGHTLY_BROKEN_STREAK,
  NIGHTLY_INTERNAL_PREFIX,
  SUITE_UNFINISHED_PREFIX,
  nightlyBrokenDescription,
  nightlyBrokenStreak,
  nightlyInternalError,
} from "./scheduler.js";

describe("the nightly that fails before any test runs (harness 2026-12-23)", () => {
  it("names the cause's first line on the run, not only in the log", () => {
    const pretty = [
      "Error: ENOTEMPTY: directory not empty, rmdir '/repo/.aftermath/nightly/p/node_modules/.pnpm'",
      "    at async rm (node:internal/fs/promises:1)",
    ].join("\n");
    expect(nightlyInternalError(pretty)).toBe(
      `${NIGHTLY_INTERNAL_PREFIX}: Error: ENOTEMPTY: directory not empty, rmdir '/repo/.aftermath/nightly/p/node_modules/.pnpm'`,
    );
    expect(nightlyInternalError("")).toBe(`${NIGHTLY_INTERNAL_PREFIX}.`);
    expect(nightlyInternalError("x".repeat(1000)).length).toBeLessThan(400);
  });

  it("counts the internal failures in a row from the newest run", () => {
    const internal = { status: "failed" as const, error: `${NIGHTLY_INTERNAL_PREFIX}: boom` };
    const red = { status: "failed" as const, error: "Main is red at abc: 2 failing tests." };
    const done = { status: "done" as const, error: null };
    expect(nightlyBrokenStreak([internal, internal, done])).toBe(2);
    expect(nightlyBrokenStreak([internal, red, internal])).toBe(1);
    // A red main is a result (its own card), not a broken nightly.
    expect(nightlyBrokenStreak([red, internal])).toBe(0);
    expect(nightlyBrokenStreak([])).toBe(0);
    // A suite that errored (another project's: exit 254, its web server never up) gives no result either.
    const unfinished = { status: "failed" as const, error: `${SUITE_UNFINISHED_PREFIX}: e2e could not run the suite (exit 254).` };
    expect(nightlyBrokenStreak([unfinished, internal, done])).toBe(2);
    // The card opens on the run that reaches the streak, once.
    expect(NIGHTLY_BROKEN_STREAK).toBe(2);
    expect(nightlyBrokenStreak([internal, internal, internal])).not.toBe(NIGHTLY_BROKEN_STREAK);
  });

  it("the card says what is lost and where the full cause is", () => {
    const text = nightlyBrokenDescription("Nightly e2e on main", `${NIGHTLY_INTERNAL_PREFIX}: boom`);
    expect(text).toContain("Nightly e2e on main");
    expect(text).toContain("boom");
    expect(text).toContain("Run now");
  });
});
