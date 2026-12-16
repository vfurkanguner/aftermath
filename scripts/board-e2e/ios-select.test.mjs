// node --test scripts/board-e2e/
// Harness 2026-12-16: cards changing only the iPhone app (apps/ios/App/Views, App/DesignSystem,
// AftermathDesign) got "No test maps to this change; ran the smoke set" from board_run_e2e and the
// Test stage: e2e/ios/iphone-sim.spec.ts (the simulator flows and the light/dark snapshots their
// Done needs) was never selected, since only top-level e2e/*.spec.ts were ever listed or mapped.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as selection from "./select.mjs";

const { isRelevantPath, selectSpecs, SMOKE_SPECS, unrunnableReason } = selection;
const IOS_APP_SPEC = "ios/iphone-sim.spec.ts";

const e2e = (path) => readFileSync(new URL(`../../e2e/${path}`, import.meta.url), "utf8");
const SPECS = [{ name: "phase-1.spec.ts", source: e2e("phase-1.spec.ts") }];
const IOS_SPECS = [{ name: IOS_APP_SPEC, source: e2e(IOS_APP_SPEC) }];
const select = (changed) => selectSpecs({ changed, specs: SPECS, iosSpecs: IOS_SPECS, captureBrowserInstalled: true });
const swift = (path) => ({ path, source: null, patch: null });

test("an iPhone app change runs the simulator spec whole, not the smoke set", () => {
  for (const path of [
    "apps/ios/App/Views/ThreadsView.swift",
    "apps/ios/App/DesignSystem/Card.swift",
    "apps/ios/AftermathDesign/Sources/AftermathDesign/Theme.swift",
    "apps/ios/Aftermath.xcodeproj/project.pbxproj",
  ]) {
    const s = select([swift(path)]);
    assert.equal(s.smoke, false, path);
    assert.deepEqual(
      s.run.map((r) => [r.name, r.tests]),
      [[IOS_APP_SPEC, null]],
      path,
    );
    assert.ok(s.run[0].count >= 8, "every test of the serial spec, ios-sim-ui-snapshots included");
  }
});

test("the simulator spec runs here (the device lane), and its own change selects it", () => {
  assert.equal(unrunnableReason(IOS_APP_SPEC, IOS_SPECS[0].source, { captureBrowserInstalled: true }), null);
  assert.ok(isRelevantPath("e2e/ios/iphone-sim.spec.ts"));
  const s = select([{ path: "e2e/ios/iphone-sim.spec.ts", source: IOS_SPECS[0].source, patch: null }]);
  assert.deepEqual(s.run.map((r) => r.name), [IOS_APP_SPEC]);
});

test("only structure selects it: a web test id it names, docs, and the suite's size leave it out", () => {
  assert.equal(selection.IOS_APP_SPEC, IOS_APP_SPEC);
  assert.equal(selection.isIosAppPath?.("apps/ios/README.md"), false);
  const web = select([
    { path: "apps/web/src/settings/remote.tsx", source: '<Switch testId="remote-access-switch" />', patch: null },
    { path: "apps/ios/README.md", source: null, patch: null },
  ]);
  assert.ok(!web.run.some((r) => r.name === IOS_APP_SPEC));
  assert.deepEqual(web.run.map((r) => r.name), SMOKE_SPECS);
  assert.equal(web.suite.specs, SPECS.length);
});
