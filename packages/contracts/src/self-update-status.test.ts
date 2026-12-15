import { describe, expect, test } from "vite-plus/test";
import { selfUpdatePending, selfUpdatePendingStatus } from "./self-update-status.js";

const SHA = "abc1234def5678901234567890abcdef12345678";

describe("selfUpdatePending", () => {
  test("every line the server writes for an update on its way is pending", () => {
    for (const build of Object.values(selfUpdatePendingStatus)) {
      expect(selfUpdatePending(build(SHA))).toBe(true);
    }
  });

  test("the lines read as the owner sees them", () => {
    expect(selfUpdatePendingStatus.waitsForIdle(SHA)).toBe("abc1234 waits for the board to be idle");
    expect(selfUpdatePendingStatus.builtWaitsForIdle(SHA)).toBe("abc1234 built; waits for the board to be idle");
    expect(selfUpdatePendingStatus.building(SHA)).toBe("Building abc1234…");
    expect(selfUpdatePendingStatus.restarting(SHA)).toBe("Restarting into abc1234…");
  });

  test.each([
    "Up to date",
    "Off",
    "Cannot read HEAD of /src/aftermath",
    "Build of abc1234 failed (not retried)",
    "abc1234 failed before (not retried)",
    "Restart into abc1234 did not happen (not retried)",
  ])("%s is not pending", (line) => {
    expect(selfUpdatePending(line)).toBe(false);
  });
});
