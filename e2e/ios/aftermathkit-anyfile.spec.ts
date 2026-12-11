/**
 * Follow-ups 5.5 (iPhone attach any file): the phone copies a picked document through
 * `NSFileCoordinator` (`PickedFile.copy`, AftermathKit), so an iCloud Drive file not yet on the
 * phone is downloaded first, never copied as its placeholder. A failed copy leaves no partial file
 * and never removes one it didn't write.
 *
 * The review asked the Test stage to run `swift test --filter AnyFileTests` in
 * apps/ios/AftermathKit (its own sandbox could not build the package manifest). This spec runs it
 * and reads the XCTest log: the suite passes, the copy-and-cleanup test passed, and the real
 * coordinator's copy passed (outside a sandbox that blocks file coordination it is never skipped).
 * The app-side wiring (the test pick → `DraftStore.keep(fileAt:)` → streamed upload → the chip
 * found by its label, not its name) is driven on the simulator by `ios-sim-attach-pdf`.
 *
 * How this can fail: the package doesn't build; a copy loses bytes or its size; a failed copy
 * leaves a file, or deletes the one already there; a refused coordination still copies; the real
 * coordinator never runs the copy.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/ios/AftermathKit");
const BUILD_MS = 10 * 60_000;

test.skip(process.platform !== "darwin", "AftermathKit's tests use Foundation's file coordination: macOS only");

test("aftermathkit-anyfile-swift-tests", async () => {
  test.setTimeout(BUILD_MS + 60_000);
  // `--disable-sandbox`: SwiftPM's own manifest sandbox can't start when the run is itself sandboxed.
  const run = spawnSync("swift", ["test", "--disable-sandbox", "--filter", "AnyFileTests"], {
    cwd: KIT,
    encoding: "utf8",
    timeout: BUILD_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const log = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  test.info().attach("swift-test.log", { body: log, contentType: "text/plain" });

  expect(run.error, "swift test ran").toBeUndefined();
  expect(run.status, `swift test --filter AnyFileTests passed:\n${log.slice(-4000)}`).toBe(0);
  expect(log).toMatch(/Test Suite 'AnyFileTests' passed/);
  expect(log).toMatch(/testPickedFileCopyKeepsTheBytesAndCleansUpAFailure\]' passed/);
  expect(log, "the real NSFileCoordinator copied the file (not skipped)").toMatch(
    /testPickedFileCopiesThroughTheRealCoordinator\]' passed/,
  );
  expect(log).not.toMatch(/error: -\[AftermathKitTests\.AnyFileTests/);
});
