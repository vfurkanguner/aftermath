import { expect, test } from "vite-plus/test";
import { following, isBlip, terminalSignsIn } from "./use-agent-sign-in";

test("a machine not reached for a moment does not end the sign-in; one gone for minutes does", () => {
  const offline = { state: "failed", failure: "offline" } as const;
  expect(isBlip(offline, 1_000, 31_000)).toBe(true);
  expect(isBlip(offline, 1_000, 200_000)).toBe(false);
  expect(isBlip({ state: "failed", failure: "exited" }, 1_000, 2_000)).toBe(false);
  expect(isBlip({ state: "started", failure: null }, 1_000, 2_000)).toBe(false);
});

test("a terminal is offered after a failure only for an account the plain login signs in", () => {
  const failed = { id: "s", agent: "claude", state: "failed", url: null, deviceCode: null, failure: "exited", detail: null } as const;
  expect(terminalSignsIn(failed)).toBe(true);
  expect(terminalSignsIn({ ...failed, ownConfig: true })).toBe(false);
  expect(terminalSignsIn({ ...failed, state: "started" })).toBe(false);
  expect(terminalSignsIn(null)).toBe(false);
  // The machine went away after it had said so.
  const gone = following({ ...failed, state: "started", failure: null, ownConfig: true }, { ...failed, failure: "offline" });
  expect(terminalSignsIn(gone)).toBe(false);
  expect(terminalSignsIn(following(null, failed))).toBe(true);
});
