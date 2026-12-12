import { expect, test } from "vite-plus/test";
import { setComputerUseBundle } from "../sandbox/policy.js";
import { seatbeltProfile } from "./test-run.js";

/** Computer use (review round 4): a sandboxed suite never reads or runs the app that holds the permissions. */
test("the test-run profile denies the computer-use app last (nothing re-allows it)", () => {
  const policy = { allowWrite: ["/tmp/x"], denyWrite: [], denyRead: [], allowRead: [] };
  expect(seatbeltProfile(policy)).not.toContain("Aftermath Computer Use.app");
  const bundle = "/Applications/Aftermath.app/Contents/Resources/Aftermath Computer Use.app";
  setComputerUseBundle(bundle);
  try {
    const lines = seatbeltProfile(policy).split("\n");
    expect(lines.at(-1)).toBe(`(deny file-read* process-exec (subpath "${bundle}"))`);
  } finally {
    setComputerUseBundle(null);
  }
});
