import { describe, expect, test } from "vite-plus/test";
import { updateTile } from "./rail-update";

/* The status bar's update pill shows only while a newer release is available (`updateTile`). */

const NOW = Date.parse("2026-12-15T12:00:00Z");

describe("updateTile", () => {
  test("no release state (a dev run, an older host) or idle: inactive, up to date", () => {
    expect(updateTile(undefined, NOW)).toMatchObject({ active: false, clickable: false, hint: "Up to date" });
    expect(updateTile({ state: "idle" }, NOW)).toMatchObject({ active: false, clickable: false, hint: "Up to date" });
  });

  test("idle after a check: the tooltip says when it checked", () => {
    expect(updateTile({ state: "idle", checkedAt: NOW - 3 * 60 * 60_000 }, NOW).hint).toBe("Up to date · checked 3h ago");
    expect(updateTile({ state: "idle", checkedAt: NOW - 5_000 }, NOW).hint).toBe("Up to date · checked just now");
  });

  test.each([
    ["available", true, true],
    ["failed", true, true],
    ["downloading", true, false],
    ["waiting", true, false],
    ["installing", true, false],
  ] as const)("%s → active %s, clickable %s", (s, active, clickable) => {
    expect(updateTile({ state: s, version: "0.2.0", checkedAt: NOW }, NOW)).toMatchObject({ active, clickable });
  });

  test("a failed install says why and offers a retry", () => {
    expect(updateTile({ state: "failed", version: "0.2.0", message: "the signature is not Aftermath's" }, NOW).hint).toBe(
      "Update to 0.2.0 failed: the signature is not Aftermath's · click to try again",
    );
  });
});
