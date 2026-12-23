import { describe, expect, it } from "vite-plus/test";
import { MAIN_VERIFIED_MAX_AGE_MS, mainUnverifiedReason } from "../scheduled/store.js";
import { withCoreSet } from "./merge-queue.js";

const HOUR = 3_600_000;
const now = Date.UTC(2026, 11, 23, 12);

describe("main without a recent whole-suite result (harness 2026-12-23)", () => {
  it("is unverified when it never had one, or the last is older than a nightly plus slack", () => {
    expect(mainUnverifiedReason(null, now)).toBe("main has no whole-suite result yet");
    expect(mainUnverifiedReason(now - 3 * HOUR, now)).toBeNull();
    expect(mainUnverifiedReason(now - MAIN_VERIFIED_MAX_AGE_MS, now)).toBeNull();
    expect(mainUnverifiedReason(now - 30 * HOUR, now)).toBe("no whole-suite result on main for 30 h");
    // 12-15 → 12-23: the week the nightly gave nothing.
    expect(mainUnverifiedReason(now - 8 * 24 * HOUR, now)).toBe("no whole-suite result on main for 8 days");
  });

  it("the merge's affected e2e check then runs the core set; every other check stays as it is", () => {
    const checks = [
      { label: "typecheck", command: "pnpm typecheck" },
      { label: "e2e tests: affected", command: "node scripts/board-e2e.mjs --base abc --no-main-check --output .aftermath/merge-e2e" },
    ];
    expect(withCoreSet(checks, null)).toBe(checks);
    const out = withCoreSet(checks, "no whole-suite result on main for 8 days");
    expect(out[0]).toBe(checks[0]);
    expect(out[1]?.command).toBe(
      "node scripts/board-e2e.mjs --base abc --no-main-check --output .aftermath/merge-e2e --core 'no whole-suite result on main for 8 days'",
    );
  });
});
