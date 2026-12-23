import type { ReleaseUpdateView } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { updateCheckText } from "./check-result.js";

const view = (patch: Partial<ReleaseUpdateView>) => ({ state: "idle", checkedAt: 1, ...patch }) as ReleaseUpdateView;

test("says what the check found", () => {
  expect(updateCheckText(view({}), view({ checkedAt: 2 }), "0.0.12").body).toBe("Version 0.0.12 is the newest.");
  expect(updateCheckText(view({}), view({ state: "available", version: "0.0.13" }), "0.0.12").body).toContain("Aftermath 0.0.13 is ready");
  expect(updateCheckText(view({}), view({ state: "downloading", version: "0.0.13" }), "0.0.12").body).toContain("0.0.13");
});

test("a check that did not get through is not called up to date", () => {
  expect(updateCheckText(view({}), view({}), "0.0.12").title).toBe("Could not check for updates");
  expect(updateCheckText(undefined, undefined, "0.0.12").title).toBe("No update check");
});
