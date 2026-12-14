import assert from "node:assert/strict";
import { test } from "node:test";
import { allScreenshotsOf, listedScreenshotName } from "./report.mjs";

// 2026-12-14 (precheck screenshots): a pre-review run lists every screenshot the tests saved,
// passing tests included, each named with its spec, its test and its file, capped.

test("every screenshot of every record, passing tests included, named by spec, test and file", () => {
  const { shots, omitted } = allScreenshotsOf([
    { test: "home in every theme", orderFile: "home-v2.spec.ts", status: "passed", screenshots: ["artifacts/home/dark.png", "artifacts/home/light.png"] },
    { test: "fails", orderFile: "a.spec.ts", status: "failed", screenshots: ["artifacts/a/x.jpg"] },
    { test: "no shots", orderFile: "a.spec.ts", status: "passed" },
    { orderFile: "torn.spec.ts", screenshots: ["artifacts/t.png"] },
    { test: "bad entries", orderFile: "b.spec.ts", screenshots: [42, ""] },
  ]);
  assert.deepEqual(shots, [
    { name: "home-v2.spec.ts › home in every theme › dark.png", from: "artifacts/home/dark.png" },
    { name: "home-v2.spec.ts › home in every theme › light.png", from: "artifacts/home/light.png" },
    { name: "a.spec.ts › fails › x.jpg", from: "artifacts/a/x.jpg" },
  ]);
  assert.equal(omitted, 0);
});

test("capped: the rest are counted", () => {
  const { shots, omitted } = allScreenshotsOf(
    [{ test: "t", orderFile: "s.spec.ts", screenshots: ["a.png", "b.png", "c.png"] }],
    2,
  );
  assert.deepEqual(shots.map((s) => s.from), ["a.png", "b.png"]);
  assert.equal(omitted, 1);
});

test("the copy's name under results/ keeps the extension", () => {
  assert.equal(listedScreenshotName(3, "artifacts/x/shot.JPG"), "all-3.jpg");
  assert.equal(listedScreenshotName(0, "artifacts/x/shot"), "all-0.png");
});
