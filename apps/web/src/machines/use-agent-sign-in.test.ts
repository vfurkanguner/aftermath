import { expect, test } from "vite-plus/test";
import { isBlip } from "./use-agent-sign-in";

test("a machine not reached for a moment does not end the sign-in; one gone for minutes does", () => {
  const offline = { state: "failed", failure: "offline" } as const;
  expect(isBlip(offline, 1_000, 31_000)).toBe(true);
  expect(isBlip(offline, 1_000, 200_000)).toBe(false);
  expect(isBlip({ state: "failed", failure: "exited" }, 1_000, 2_000)).toBe(false);
  expect(isBlip({ state: "started", failure: null }, 1_000, 2_000)).toBe(false);
});
