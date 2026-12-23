// node --test scripts/board-e2e/
// Harness 2026-12-23: main's whole suite gave no result for a week (the nightly failed before its
// tests ran), and the app's restart and kill tests (phase-2) broke unseen: no card's selection named
// them. When main has no recent whole-suite result the board passes `--core <why>`, and every run
// adds the life-cycle tests (`CORE_TESTS`), pinned past the budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CORE_TESTS, selectSpecs } from "./select.mjs";

const spec = (name, titles) => ({ name, source: titles.map((t) => `test("${t}", async () => {});`).join("\n") });
const specs = [
  spec("phase-1.spec.ts", ["boots", "connects"]),
  spec("phase-2.spec.ts", ["restart-mid-turn", "restart-mid-approval", "server-sigkill-mid-turn", "add-project", "markdown-streams"]),
  spec("phase-14-hygiene.spec.ts", ["hygiene-quit-clean", "hygiene-kill-clean"]),
  spec("phase-7.spec.ts", ["composer chip"]),
];
const changed = [{ path: "apps/web/src/chat/composer-controls.tsx", source: "export const chip = 1;\n", patch: null }];
const names = (selection) => selection.run.map((r) => r.name).sort();

test("main verified: the core set is not added", () => {
  const s = selectSpecs({ changed, specs, captureBrowserInstalled: true, core: null });
  assert.ok(!names(s).includes("phase-14-hygiene.spec.ts"));
});

test("main not verified: the life-cycle tests run, phase-2 narrowed to them, with the reason", () => {
  const s = selectSpecs({ changed, specs, captureBrowserInstalled: true, core: "no whole-suite result on main for 3 days" });
  for (const { spec: name } of CORE_TESTS) assert.ok(names(s).includes(name), `${name} runs`);
  const phase2 = s.run.find((r) => r.name === "phase-2.spec.ts");
  assert.deepEqual((phase2.tests ?? []).map((t) => t.title).sort(), ["restart-mid-approval", "restart-mid-turn", "server-sigkill-mid-turn"]);
  assert.ok(JSON.stringify(s).includes("core set (no whole-suite result on main for 3 days)"));
});

test("the nightly runs everything anyway: no core reason", () => {
  const s = selectSpecs({ changed, specs, captureBrowserInstalled: true, core: "x", nightly: true });
  assert.ok(!JSON.stringify(s).includes("core set"));
});
