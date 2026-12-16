// node --test scripts/board-e2e/
// Harness 2026-12-16: cards changing only the iPhone app (apps/ios/App/Views, App/DesignSystem,
// AftermathDesign) got "No test maps to this change; ran the smoke set" from board_run_e2e and the
// Test stage: e2e/ios/iphone-sim.spec.ts (the simulator flows and the light/dark snapshots their
// Done needs) was never selected, since only top-level e2e/*.spec.ts were ever listed or mapped.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { rerunSelection, specNameOf } from "./rerun.mjs";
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

// Review of AFT-544.
const ALL_IOS = ["ios/iphone-sim.spec.ts", "ios/aftermathkit-anyfile.spec.ts", "ios/iphone-account-sign-in.spec.ts"].map((name) => ({
  name,
  source: e2e(name),
}));
const selectAll = (changed) => selectSpecs({ changed, specs: SPECS, iosSpecs: ALL_IOS, captureBrowserInstalled: true });
const names = (s) => s.run.map((r) => r.name).sort();

test("each e2e/ios spec runs when the part of the app it was written for changes", () => {
  assert.deepEqual(names(selectAll([swift("apps/ios/App/Views/ThreadsView.swift")])), [IOS_APP_SPEC]);
  assert.deepEqual(names(selectAll([swift("apps/ios/AftermathKit/Sources/AftermathKit/PickedFile.swift")])), [
    "ios/aftermathkit-anyfile.spec.ts",
    "ios/iphone-account-sign-in.spec.ts",
    IOS_APP_SPEC,
  ]);
  for (const path of ["apps/ios/Config/Aftermath.xcconfig", "apps/ios/Aftermath.xcodeproj/project.pbxproj", "apps/ios/App/Models/AccountModel.swift"])
    assert.deepEqual(names(selectAll([swift(path)])), ["ios/iphone-account-sign-in.spec.ts", IOS_APP_SPEC], path);
  assert.deepEqual(names(selectAll([swift("apps/ios/AftermathKit/README.md")])), SMOKE_SPECS);
});

const allNames = [...SPECS, ...ALL_IOS].map((s) => s.name);
const sources = new Map([...SPECS, ...ALL_IOS].map((s) => [s.name, s.source]));
const rerunOpts = {
  known: new Set(allNames),
  specOf: specNameOf(allNames),
  countOf: (name, tests) => (tests === null ? selection.testBlocksOf(sources.get(name) ?? "").blocks.length : tests.length),
};
/** Playwright's title for a test (file part relative to e2e/, the config's testDir): what --grep matches. */
const playwrightTitle = (spec, title) => `${spec} ${title}`;

test("a failed iPhone test re-run after main moved keeps its spec's name, so the grep matches it", () => {
  // Reports name the spec by its file name.
  const s = rerunSelection(selectAll([]), ["iphone-sim.spec.ts › ios-sim-ui-snapshots"], rerunOpts);
  assert.deepEqual(s.run.map((r) => [r.name, r.count]), [[IOS_APP_SPEC, 1]]);
  const grep = new RegExp(selection.grepOf(s));
  assert.ok(grep.test(playwrightTitle(IOS_APP_SPEC, "ios-sim-ui-snapshots")), String(grep));
});

test("main's commits selecting the iPhone spec too: one entry, run whole, counted whole", () => {
  const fromMain = selectAll([swift("apps/ios/App/Views/ThreadsView.swift")]);
  const s = rerunSelection(fromMain, ["iphone-sim.spec.ts › ios-sim-ui-snapshots"], rerunOpts);
  const whole = selection.testBlocksOf(sources.get(IOS_APP_SPEC)).blocks.length;
  assert.deepEqual(s.run.map((r) => [r.name, r.tests, r.count]), [[IOS_APP_SPEC, null, whole]]);
});
