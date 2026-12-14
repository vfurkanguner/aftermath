// node --test scripts/board-e2e/
// Regression (2026-12-13): ordinary UI cards were planned as whole-suite runs (~850 tests, ~70 min,
// one at a time): Skills and Plugins and Join a shared board for one route registered in the
// server's HTTP entry, Sign in screens for one IPC handler in the desktop main process, and both
// for two names added to the shared icon table. Only the public selection API is used here, so the
// test reads the same before and after the fix (narrow.test.mjs covers the rules one by one).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUDIT_SPEC, selectionNotes, selectSpecs } from "./select.mjs";

const spec = (name, body) => ({ name, source: `import { launch } from "./helpers/launch";\n${body}` });
const SPECS = [
  spec("phase-1.spec.ts", 'test("boots", () => {});'),
  spec("skills-plugins.spec.ts", 'test("lists skills", () => { getByTestId("skills-panel-list"); });'),
  spec("rail.spec.ts", 'test("rail", () => { getByTestId("rail-board-icon"); });'),
  spec("phase-4.spec.ts", 'test("another", () => {});'),
  spec(AUDIT_SPEC, 'test("every screen", () => {});'),
];
const HTTP_PATCH = `--- a/packages/server/src/http.ts
+++ b/packages/server/src/http.ts
@@ -88,0 +89 @@ import { mcpServerHandlersLayer } from "./handlers/mcp-servers.js";
+import { makeSkillsHandlers } from "./handlers/skills.js";
@@ -1045,0 +1047 @@ export const startServer = (
+      makeSkillsHandlers().pipe(Layer.provide(Layer.succeedContext(db))),
`;
const ICON_SRC = `import { AppleLogoIcon } from "@phosphor-icons/react/AppleLogo";
import { CheckIcon } from "@phosphor-icons/react/Check";

export const GLYPHS = {
  approve: CheckIcon,
  apple: AppleLogoIcon,
};

export function Icon({ name }) {
  const Glyph = GLYPHS[name];
  return <Glyph />;
}
`;
const ICON_PATCH = `@@ -0,0 +1 @@
+import { AppleLogoIcon } from "@phosphor-icons/react/AppleLogo";
@@ -5,0 +6 @@ export const GLYPHS = {
+  apple: AppleLogoIcon,
`;
const SOURCES = [
  { path: "apps/web/src/components/ui/icon.tsx", source: ICON_SRC },
  {
    path: "apps/web/src/shell/rail.tsx",
    source: `import { Icon } from "../components/ui/icon";\nexport const Rail = () => <Icon name="board" data-testid="rail-board-icon" />;\n`,
  },
];

test("a UI card that registers its route and adds an icon runs its own tests and the UI audit, not the whole suite", () => {
  const s = selectSpecs({
    changed: [
      { path: "packages/server/src/http.ts", source: "", patch: HTTP_PATCH },
      { path: "apps/web/src/components/ui/icon.tsx", source: ICON_SRC, patch: ICON_PATCH },
      {
        path: "apps/web/src/skills/skills-panel.tsx",
        source: 'export const SkillsPanel = () => <ul data-testid="skills-panel-list" />;',
        patch: null,
      },
    ],
    specs: SPECS,
    sources: SOURCES,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.whole, [], "no whole-suite reason");
  assert.deepEqual(
    s.run.map((r) => r.name).sort(),
    [AUDIT_SPEC, "skills-plugins.spec.ts"].sort(),
  );
  const notes = selectionNotes(s);
  assert.match(notes[0], /^Ran only the tests this change affects: 2 of the suite's 5 tests/);
  // Why the boot file did not trigger the whole suite is in the report.
  assert.ok(notes.some((n) => /packages\/server\/src\/http\.ts .*changed by additions only/.test(n)), notes.join("\n"));
});
