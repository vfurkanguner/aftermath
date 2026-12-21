// node --test scripts/board-e2e/
// 2026-12-13: UI cards were planned as whole-suite runs (~850 tests, ~70 min, one at a time) for
// changes that affect a few screens: a route registered in the server's HTTP entry, an IPC handler
// added to the desktop main process, two icon names added to the shared icon table, a helper
// function rewritten. These pin the narrowed trigger, with diffs shaped like those cards'.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUDIT_SPEC,
  addedVariants,
  changedNamesOf,
  changedPartTokens,
  helperUsers,
  isAdditiveChange,
  renderSites,
  selectionNotes,
  selectSpecs,
  wholeSuiteReasons,
  wholeSuiteSlotReasons,
} from "./select.mjs";

const spec = (name, body) => ({ name, source: `import { launch } from "./helpers/launch";\n${body}` });
const SPECS = [
  spec("phase-1.spec.ts", 'test("boots", () => {});'),
  spec("skills-plugins.spec.ts", 'test("lists skills", () => { getByTestId("skills-panel-list"); });'),
  spec("phase-3.spec.ts", 'test("other", () => {});'),
  spec("phase-4.spec.ts", 'test("another", () => {});'),
];

// The Skills and Plugins card's diff of packages/server/src/http.ts: an import and one layer.
const HTTP_PATCH = `diff --git a/packages/server/src/http.ts b/packages/server/src/http.ts
--- a/packages/server/src/http.ts
+++ b/packages/server/src/http.ts
@@ -88,0 +89 @@ import { mcpServerHandlersLayer } from "./handlers/mcp-servers.js";
+import { makeSkillsHandlers } from "./handlers/skills.js";
@@ -1045,0 +1047,2 @@ export const startServer = (
+      // Skills and Plugins (UI v2): what the CLI loads.
+      makeSkillsHandlers().pipe(Layer.provide(Layer.succeedContext(db))),
`;

// The Sign in screens card's diff of apps/desktop/src/main.ts: an import rewritten to name one
// more channel, a new handler, its call.
const MAIN_PATCH = `--- a/apps/desktop/src/main.ts
+++ b/apps/desktop/src/main.ts
@@ -13 +13 @@ import { e2eHidden } from "./window.js";
-import { OPEN_AUTH_URL_CHANNEL, OPEN_REMOTE_WINDOW_CHANNEL } from "./ipc.js";
+import { OPEN_AUTH_URL_CHANNEL, OPEN_MAIL_APP_CHANNEL, OPEN_REMOTE_WINDOW_CHANNEL } from "./ipc.js";
@@ -169,0 +170,4 @@ const installLocalNetworkSettingsIpc = (win: BrowserWindow): void => {
+/** "Open Mail" in \`win\`. */
+const installMailAppIpc = (win: BrowserWindow): void => {
+  win.webContents.ipc.handle(OPEN_MAIL_APP_CHANNEL, async () => true);
+};
@@ -203,0 +219 @@ const installWindow = (opened: BrowserWindow): void => {
+  installMailAppIpc(opened);
`;

/** A file of `length` lines, each `// …` but the ones given (1-based line → text). */
const fileOf = (length, lines) =>
  Array.from({ length }, (_, i) => lines[i + 1] ?? `// line ${i + 1}`).join("\n") + "\n";
// apps/desktop/src/main.ts after MAIN_PATCH: the new function is wholly added; its call sits in
// installWindow.
const MAIN_SRC = fileOf(221, {
  13: 'import { OPEN_AUTH_URL_CHANNEL, OPEN_MAIL_APP_CHANNEL, OPEN_REMOTE_WINDOW_CHANNEL } from "./ipc.js";',
  169: "const installLocalNetworkSettingsIpc = (win: BrowserWindow): void => {};",
  170: '/** "Open Mail" in `win`. */',
  171: "const installMailAppIpc = (win: BrowserWindow): void => {",
  172: "  win.webContents.ipc.handle(OPEN_MAIL_APP_CHANNEL, async () => true);",
  173: "};",
  200: "const installWindow = (opened: BrowserWindow): void => {",
  201: "  watchWindow(opened);",
  219: "  installMailAppIpc(opened);",
  220: "};",
});

// A rewrite of the boot path: a line of it removed.
const REWRITE_PATCH = `--- a/packages/server/src/http.ts
+++ b/packages/server/src/http.ts
@@ -1045 +1045 @@ export const startServer = (
-      authHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth))),
+      authHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth2))),
`;

const change = (path, source = "", patch = null) => ({ path, source, patch });

test("regression: a boot file changed by additions only is no whole-suite reason; the report says why", () => {
  const s = selectSpecs({
    changed: [
      change("packages/server/src/http.ts", "", HTTP_PATCH),
      change("apps/web/src/skills/skills-panel.tsx", 'export const SkillsPanel = () => <ul data-testid="skills-panel-list" />;'),
    ],
    specs: SPECS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.whole, []);
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["skills-plugins.spec.ts"],
  );
  assert.deepEqual(wholeSuiteSlotReasons(s), []);
  const notes = selectionNotes(s);
  assert.match(notes[0], /^Ran only the tests this change affects: 1 of the suite's 4 tests/);
  assert.ok(
    notes.some((n) => /^Narrowed: packages\/server\/src\/http\.ts \(the server's HTTP entry\) changed by additions only/.test(n)),
    notes.join("\n"),
  );
});

test("an import rewritten to name one more binding is still an addition; any other removed line is not", () => {
  assert.equal(isAdditiveChange(HTTP_PATCH), true);
  assert.equal(isAdditiveChange(MAIN_PATCH, MAIN_SRC), true);
  assert.equal(isAdditiveChange(REWRITE_PATCH), false);
  // Unknown (a new or deleted file): never additive.
  assert.equal(isAdditiveChange(null), false);
  assert.deepEqual(wholeSuiteReasons([change("apps/desktop/src/main.ts", MAIN_SRC, MAIN_PATCH)]), []);
  // Without the file to place them, the new function's lines are not known to be wholly new.
  assert.equal(isAdditiveChange(MAIN_PATCH, null), false);
  // The whole suite stays, with the file that triggered it, for a rewrite or an unknown change.
  assert.deepEqual(wholeSuiteReasons([change("packages/server/src/http.ts", "", REWRITE_PATCH)]), [
    "packages/server/src/http.ts changed: the server's HTTP entry, the app's boot path (more than a new import, registration or new function)",
  ]);
  const s = selectSpecs({
    changed: [change("packages/server/src/http.ts", "", REWRITE_PATCH)],
    specs: SPECS,
    captureBrowserInstalled: true,
  });
  // 2026-12-13 (main batch): a card's run never takes the whole suite; the reason is kept as
  // deferred to main's next batch, and the run asks for no whole-suite slot.
  assert.deepEqual(s.whole, []);
  assert.match(s.deferred[0], /^packages\/server\/src\/http\.ts changed: /);
  assert.deepEqual(wholeSuiteSlotReasons(s), []);
  assert.equal(wholeSuiteReasons([change("e2e/run.mjs", "", HTTP_PATCH)]).length, 1, "the harness: always whole");
});

test("review: an added statement that may change every screen's boot keeps the whole suite", () => {
  const added = (line) => `@@ -1044,0 +1045 @@ export const startServer = (\n+${line}\n`;
  // A global middleware, a service replaced for every layer, an early return, a top-level call.
  for (const line of [
    "  app.use(cors());",
    "  Layer.provide(FakeDbLayer),",
    "  if (process.env.X) return;",
    "startTelemetry();",
  ])
    assert.equal(isAdditiveChange(added(line)), false, line);
  // Registrations stay narrowable: a handler layer, an IPC install call, a preload bridge entry.
  for (const line of [
    "      boardSharingHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth))),",
    "      makeSkillsHandlers().pipe(Layer.provide(Layer.succeedContext(db))),",
    "  installMailAppIpc(opened);",
    "  openMailApp: (): Promise<boolean> => ipcRenderer.invoke(OPEN_MAIL_APP_CHANNEL),",
  ])
    assert.equal(isAdditiveChange(added(line)), true, line);
  // A wholly new top-level declaration that runs something when the module loads is not inert.
  const src = fileOf(4, { 2: "const server = startSomething();" });
  assert.equal(isAdditiveChange("@@ -1,0 +2 @@\n+const server = startSomething();\n", src), false);
  // A removed line shaped like a comment that still holds code is a rewrite.
  for (const line of [" * scale", "/* x */ doThing();", "/* open"])
    assert.equal(isAdditiveChange(`@@ -5 +4,0 @@\n-${line}\n`), false, line);
  assert.equal(isAdditiveChange("@@ -5 +4,0 @@\n-// old note\n"), true);
  assert.equal(isAdditiveChange("@@ -5 +4,0 @@\n-/* old note */\n"), true);
});

// ---------------------------------------------------------------- shared UI components

const ICON_NAMES_SRC = `/** Every icon name. */
export const ICON_NAMES = [
  "approve",
  "deny",
  // Sign-in: the Apple logo and an email link.
  "apple",
  "mail",
] as const;
export type IconName = (typeof ICON_NAMES)[number];

export const isIconName = (name: string): name is IconName => (ICON_NAMES as readonly string[]).includes(name);
`;
const ICON_NAMES_PATCH = `@@ -4,0 +5,3 @@ export const ICON_NAMES = [
+  // Sign-in: the Apple logo and an email link.
+  "apple",
+  "mail",
`;
const ICON_SRC = `import { AppleLogoIcon } from "@phosphor-icons/react/AppleLogo";
import { CheckIcon } from "@phosphor-icons/react/Check";
import type { IconName } from "./icon-names";

export const GLYPHS: Readonly<Record<IconName, PhosphorIcon>> = {
  approve: CheckIcon,
  apple: AppleLogoIcon,
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const Glyph = GLYPHS[name];
  return <Glyph size={size} />;
}
`;
const ICON_PATCH = `@@ -0,0 +1 @@
+import { AppleLogoIcon } from "@phosphor-icons/react/AppleLogo";
@@ -6,0 +7 @@ export const GLYPHS: Readonly<Record<IconName, PhosphorIcon>> = {
+  apple: AppleLogoIcon,
`;
// The same file with the component itself changed (its default size).
const ICON_BODY_PATCH = `@@ -10 +10 @@ export const GLYPHS: Readonly<Record<IconName, PhosphorIcon>> = {
-export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
+export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
`;
const BUTTON_SRC = `import { Icon } from "./icon";
export function IconButton({ icon }: { icon: string }) {
  return <button><Icon name={icon} /></button>;
}
`;
const SOURCES = [
  { path: "apps/web/src/components/ui/icon-names.ts", source: ICON_NAMES_SRC },
  { path: "apps/web/src/components/ui/icon.tsx", source: ICON_SRC },
  { path: "apps/web/src/components/ui/icon-button.tsx", source: BUTTON_SRC },
  {
    path: "apps/web/src/board/toolbar.tsx",
    source: `import { IconButton } from "@/components/ui/icon-button";\nexport const Toolbar = () => <IconButton icon="board" data-testid="board-toolbar-add" />;\n`,
  },
  {
    path: "apps/web/src/shell/rail.tsx",
    source: `import { Icon } from "../components/ui/icon";\nexport const Rail = () => <Icon name="board" data-testid="rail-board-icon" />;\n`,
  },
];
const UI_SPECS = [
  spec("phase-1.spec.ts", 'test("boots", () => {});'),
  spec("board.spec.ts", 'test("adds", () => { getByTestId("board-toolbar-add"); });'),
  spec("rail.spec.ts", 'test("rail", () => { getByTestId("rail-board-icon"); });'),
  spec(AUDIT_SPEC, 'test("every screen", () => {});'),
];

test("regression: new entries in the shared icon table select the UI audit, not every screen with an icon", () => {
  assert.deepEqual(changedNamesOf(ICON_NAMES_SRC, ICON_NAMES_PATCH), []);
  assert.deepEqual(changedNamesOf(ICON_SRC, ICON_PATCH), []);
  assert.deepEqual(renderSites("apps/web/src/components/ui/icon.tsx", ICON_SRC, SOURCES, []), []);
  const s = selectSpecs({
    changed: [
      change("apps/web/src/components/ui/icon-names.ts", ICON_NAMES_SRC, ICON_NAMES_PATCH),
      change("apps/web/src/components/ui/icon.tsx", ICON_SRC, ICON_PATCH),
    ],
    specs: UI_SPECS,
    sources: SOURCES,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => r.name),
    [AUDIT_SPEC],
  );
  const notes = selectionNotes(s);
  assert.ok(
    notes.some((n) => /^Narrowed: apps\/web\/src\/components\/ui\/icon\.tsx changed, but no component it renders did \(only new table entries/.test(n)),
    notes.join("\n"),
  );
});

test("a change to a shared component's own code still selects every screen that renders it, through its wrappers", () => {
  assert.deepEqual(changedNamesOf(ICON_SRC, ICON_BODY_PATCH), ["Icon"]);
  const s = selectSpecs({
    changed: [change("apps/web/src/components/ui/icon.tsx", ICON_SRC, ICON_BODY_PATCH)],
    specs: UI_SPECS,
    sources: SOURCES,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => r.name).sort(),
    [AUDIT_SPEC, "board.spec.ts", "rail.spec.ts"].sort(),
  );
  // No diff (a new or untracked file): every name, as before.
  assert.equal(changedNamesOf(ICON_SRC, null), null);
  assert.deepEqual(
    renderSites("apps/web/src/components/ui/icon.tsx", ICON_SRC, SOURCES, null).map((x) => x.id).sort(),
    ["board-toolbar-add", "rail-board-icon"],
  );
});

test("regression: a new entry in a table the module iterates changes the table and what renders it", () => {
  const TABS_SRC = `export const TABS = [
  "home",
  "skills",
];

export function TabBar() {
  return <nav>{TABS.map((t) => <a key={t}>{t}</a>)}</nav>;
}
`;
  const TABS_PATCH = `@@ -2,0 +3 @@ export const TABS = [
+  "skills",
`;
  assert.deepEqual(changedNamesOf(TABS_SRC, TABS_PATCH).sort(), ["TABS", "TabBar"]);
  const sources = [
    { path: "apps/web/src/components/ui/tab-bar.tsx", source: TABS_SRC },
    {
      path: "apps/web/src/shell/home.tsx",
      source: `import { TabBar } from "@/components/ui/tab-bar";\nexport const Home = () => <TabBar data-testid="home-tabs" />;\n`,
    },
  ];
  const s = selectSpecs({
    changed: [change("apps/web/src/components/ui/tab-bar.tsx", TABS_SRC, TABS_PATCH)],
    specs: [...UI_SPECS, spec("home.spec.ts", 'test("tabs", () => { getByTestId("home-tabs"); });')],
    sources,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.run.map((r) => r.name).sort(), [AUDIT_SPEC, "home.spec.ts"].sort());
  // Iterated in any other way, or used nowhere in its module: changed too.
  // A cast passed on to a call is no lookup of the table, even when the call's result is (review
  // 2026-12-21: `pick(TABS as any, other).includes(k)` counted as an inert lookup).
  for (const use of [
    "Object.keys(TABS)",
    "[...TABS]",
    "render(TABS)",
    "TABS.length",
    "[TABS[0], ...TABS]",
    "{ ...TABS, a: TABS[0] }",
    'pick(TABS as any, other).includes("x")',
    'toList(TABS as Foo).has("x")',
  ]) {
    const src = TABS_SRC.replace("TABS.map((t) => <a key={t}>{t}</a>)", use);
    assert.ok(changedNamesOf(src, TABS_PATCH).includes("TABS"), use);
  }
  assert.ok(changedNamesOf(TABS_SRC.replace(/export function[\s\S]*$/, ""), TABS_PATCH).includes("TABS"));
  // Looked up by key (`TABS[i]`, `TABS?.[i]`) or named as a type only: inert, as before.
  // A membership test (`TABS.includes(k)`, `(TABS as readonly string[]).includes(k)`, `.has`,
  // `.indexOf`) is a lookup by key too (main red 2026-12-15: `isIconName` made a new icon name
  // select every screen with an icon).
  for (const use of [
    "TABS[0]",
    "TABS?.[0]",
    'TABS.includes("x")',
    'TABS?.includes("x")',
    '(TABS as readonly string[]).includes("x")',
    'TABS.has("x")',
    'TABS.indexOf("x")',
  ]) {
    const src = TABS_SRC.replace("TABS.map((t) => <a key={t}>{t}</a>)", use);
    assert.deepEqual(changedNamesOf(src, TABS_PATCH), [], use);
  }
});

test("a changed table entry (not an added one) changes the table and what uses it", () => {
  const patch = `@@ -6 +6 @@ export const GLYPHS: Readonly<Record<IconName, PhosphorIcon>> = {
-  approve: OldIcon,
+  approve: CheckIcon,
`;
  assert.deepEqual(changedNamesOf(ICON_SRC, patch).sort(), ["GLYPHS", "Icon"]);
  // A changed top-level statement that declares nothing: unknown, every name.
  assert.equal(changedNamesOf("setup();\nexport const A = 1;\n", "@@ -1 +1 @@\n-init();\n+setup();\n"), null);
});

test("regression: a new name in a table the module only tests membership of changes nothing that rendered before", () => {
  // 2026-12-15: a status bar card adding the "ports" icon name selected 141 tests.
  const src = `${ICON_NAMES_SRC}export const isIconName = (name: string): name is IconName => (ICON_NAMES as readonly string[]).includes(name);\n`;
  assert.deepEqual(changedNamesOf(src, ICON_NAMES_PATCH), []);
  assert.deepEqual(changedNamesOf(src.replace("(ICON_NAMES as readonly string[]).includes", "ICON_NAMES.includes"), ICON_NAMES_PATCH), []);
  assert.ok(changedNamesOf(src.replace("(ICON_NAMES as readonly string[]).includes(name)", "ICON_NAMES.filter(Boolean)"), ICON_NAMES_PATCH).includes("ICON_NAMES"));
});

const VARIANT_BUTTON_SRC = `import { cva } from "class-variance-authority";

const buttonVariants = cva("inline-flex", {
  variants: {
    size: {
      sm: "h-6",
      // A 28 px action on a list row.
      row: "h-7 gap-1.5",
    },
  },
});

export function Button({ size, ...props }) {
  return <button className={buttonVariants({ size })} {...props} />;
}
`;
const VARIANT_PATCH = `@@ -6,0 +7,2 @@ const buttonVariants = cva("inline-flex", {
+      // A 28 px action on a list row.
+      row: "h-7 gap-1.5",
`;
const VARIANT_SOURCES = [
  { path: "apps/web/src/components/ui/button.tsx", source: VARIANT_BUTTON_SRC },
  {
    path: "apps/web/src/machines/machines.tsx",
    source: `import { Button } from "@/components/ui/button";\nexport const M = () => <><Button size="row" data-testid="machine-open" /><Button size="sm" data-testid="machine-add" /></>;\n`,
  },
  {
    path: "apps/web/src/board/toolbar.tsx",
    source: `import { Button } from "@/components/ui/button";\nexport const T = () => <Button data-testid="board-toolbar-add" />;\n`,
  },
];

test("regression: a new variant of a shared UI primitive selects the screens rendering that variant, not every screen using it", () => {
  // 2026-12-15: a card adding a `row` size to Button selected 187 tests, every screen with a button.
  assert.deepEqual(addedVariants(VARIANT_BUTTON_SRC, VARIANT_PATCH), ["row"]);
  const s = selectSpecs({
    changed: [change("apps/web/src/components/ui/button.tsx", VARIANT_BUTTON_SRC, VARIANT_PATCH)],
    specs: [
      ...UI_SPECS,
      spec("machines.spec.ts", 'test("opens", () => { getByTestId("machine-open"); });\ntest("adds", () => { getByTestId("machine-add"); });'),
    ],
    sources: VARIANT_SOURCES,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      ["machines.spec.ts", ["opens"]],
      [AUDIT_SPEC, null],
    ].sort(),
  );
  assert.match(s.run.find((r) => r.name === "machines.spec.ts").tests[0].why[0], /^renders <Button> with variant row \(components\/ui\/button\.tsx changed\) in machines\/machines\.tsx as machine-open$/);
  // Review of 2026-12-15: a key added to `defaultVariants` (or `compoundVariants`) changes every
  // render that does not pass the prop: a full change, every screen with a Button.
  const withDefaults = VARIANT_BUTTON_SRC.replace(
    "    },\n  },\n});",
    '    },\n  },\n  compoundVariants: [\n    {\n      size: "sm",\n      class: "px-1",\n    },\n  ],\n  defaultVariants: {\n    variant: "ghost",\n    size: "sm",\n  },\n});',
  );
  const defaultLine = withDefaults.split("\n").indexOf('    size: "sm",') + 1;
  assert.equal(addedVariants(withDefaults, `@@ -${defaultLine - 1},0 +${defaultLine} @@\n+    size: "sm",\n`), null);
  const compoundLine = withDefaults.split("\n").indexOf('      class: "px-1",') + 1;
  assert.equal(addedVariants(withDefaults, `@@ -${compoundLine - 1},0 +${compoundLine} @@\n+      class: "px-1",\n`), null);
  const d = selectSpecs({
    changed: [change("apps/web/src/components/ui/button.tsx", withDefaults, `@@ -${defaultLine - 1},0 +${defaultLine} @@\n+    size: "sm",\n`)],
    specs: [
      ...UI_SPECS,
      spec("machines.spec.ts", 'test("opens", () => { getByTestId("machine-open"); });\ntest("adds", () => { getByTestId("machine-add"); });'),
    ],
    sources: [{ path: "apps/web/src/components/ui/button.tsx", source: withDefaults }, ...VARIANT_SOURCES.slice(1)],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(d.run.map((r) => r.name).sort(), [AUDIT_SPEC, "board.spec.ts", "machines.spec.ts"].sort());
  // The new variant in the same file is still a new variant.
  const rowLine = withDefaults.split("\n").indexOf('      row: "h-7 gap-1.5",') + 1;
  assert.deepEqual(addedVariants(withDefaults, `@@ -${rowLine - 1},0 +${rowLine} @@\n+      row: "h-7 gap-1.5",\n`), ["row"]);
  // A changed variant (not an added one), or a change outside the table: every render, as before.
  assert.equal(addedVariants(VARIANT_BUTTON_SRC, `@@ -6 +6 @@\n-      sm: "h-5",\n+      sm: "h-6",\n`), null);
  assert.equal(addedVariants(VARIANT_BUTTON_SRC, `@@ -14 +14 @@\n-  return <button />;\n+  return <button className={buttonVariants({ size })} {...props} />;\n`), null);
});

// ---------------------------------------------------------------- e2e helpers

const PROJECT_HELPER = `import { expect } from "@playwright/test";

export async function addProject(page, repo) {
  await page.getByTestId("rail-project").click();
}

export async function serverPid(page) {
  await page.getByTestId("sidebar-account").hover();
}

export const projectTile = (page, name) => page.locator(name);
`;
const SCM_HELPER = `import { serverPid } from "./project";
export async function pidTwice(page) {
  return [await serverPid(page), await serverPid(page)];
}
`;
const HELPERS = [
  { name: "project.ts", source: PROJECT_HELPER },
  { name: "scm.ts", source: SCM_HELPER },
];
const HELPER_SPECS = [
  {
    name: "a.spec.ts",
    source: `import { addProject, serverPid } from "./helpers/project";\ntest("adds", () => { addProject(); });\ntest("pid", () => { serverPid(); });\n`,
  },
  {
    name: "b.spec.ts",
    source: `import { addProject } from "./helpers/project";\ntest.beforeEach(() => addProject());\ntest("one", () => {});\ntest("two", () => {});\n`,
  },
  { name: "c.spec.ts", source: `import { pidTwice } from "./helpers/scm";\ntest("twice", () => { pidTwice(); });\ntest("not", () => {});\n` },
  { name: "phase-1.spec.ts", source: 'test("boots", () => {});' },
];

test("regression: a changed helper function selects the tests that use it, not every importer whole", () => {
  const patch = `@@ -8 +8 @@ export async function serverPid(page) {
-  await page.getByTestId("server-status").hover();
+  await page.getByTestId("sidebar-account").hover();
`;
  assert.deepEqual(changedNamesOf(PROJECT_HELPER, patch), ["serverPid"]);
  assert.deepEqual([...helperUsers("project", ["serverPid"], HELPERS)].map(([m, n]) => [m, [...n]]), [
    ["project", ["serverPid"]],
    ["scm", ["pidTwice"]],
  ]);
  const s = selectSpecs({
    changed: [change("e2e/helpers/project.ts", PROJECT_HELPER, patch)],
    specs: HELPER_SPECS,
    helpers: HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      ["a.spec.ts", ["pid"]],
      ["c.spec.ts", ["twice"]],
    ],
  );
  assert.match(s.run.find((r) => r.name === "c.spec.ts").why[0], /through helpers\/scm/);
});

test("a helper function a hook uses runs its importers whole; a new export alone selects nothing", () => {
  const patch = `@@ -4 +4 @@ export async function addProject(page, repo) {
-  await page.getByTestId("project-row").click();
+  await page.getByTestId("rail-project").click();
`;
  const s = selectSpecs({
    changed: [change("e2e/helpers/project.ts", PROJECT_HELPER, patch)],
    specs: HELPER_SPECS,
    helpers: HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      ["a.spec.ts", ["adds"]],
      ["b.spec.ts", null],
    ],
  );
  const added = `@@ -10,0 +11 @@
+export const projectTile = (page, name) => page.locator(name);
`;
  const n = selectSpecs({
    changed: [change("e2e/helpers/project.ts", PROJECT_HELPER, added)],
    specs: HELPER_SPECS,
    helpers: HELPERS,
    captureBrowserInstalled: true,
  });
  assert.equal(n.smoke, true);
  assert.ok(selectionNotes(n).some((x) => /^Narrowed: e2e\/helpers\/project\.ts changed, but no test uses what changed in it/.test(x)));
});

test("review: a renamed or deleted helper export selects the specs that still call its old name", () => {
  const renamed = "export function bar(page) {\n  return page;\n}\n";
  const renamePatch = "@@ -1 +1 @@\n-export function foo(page) {\n+export function bar(page) {\n";
  assert.deepEqual(changedNamesOf(renamed, renamePatch).sort(), ["bar", "foo"]);
  const deletedSrc = "export function a() {\n  return 1;\n}\n\nexport function c() {\n  return 3;\n}\n";
  const deletePatch = "@@ -5,4 +4,0 @@\n-export function b() {\n-  return 2;\n-}\n-\n";
  assert.ok(changedNamesOf(deletedSrc, deletePatch).includes("b"));
  assert.ok(changedNamesOf("export const a = 1;\n", "@@ -2 +1,0 @@\n-export { b as c };\n").includes("c"));
  const specs = [
    { name: "old.spec.ts", source: 'import { foo, b } from "./helpers/x";\ntest("calls foo", () => { foo(); });\ntest("calls b", () => { b(); });\ntest("none", () => {});\n' },
    { name: "phase-1.spec.ts", source: 'test("boots", () => {});' },
  ];
  for (const [source, patch, title] of [
    [renamed, renamePatch, "calls foo"],
    [deletedSrc, deletePatch, "calls b"],
  ]) {
    const s = selectSpecs({
      changed: [change("e2e/helpers/x.ts", source, patch)],
      specs,
      helpers: [{ name: "x.ts", source }],
      captureBrowserInstalled: true,
    });
    assert.deepEqual(
      s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]),
      [["old.spec.ts", [title]]],
      title,
    );
  }
});

// ---------------------------------------------------------------- shared helpers (launch, seed)

const LAUNCH_HELPER = `import { _electron } from "@playwright/test";

export async function launchApp(opts = {}) {
  return _electron.launch({
    env: {
      AFTERMATH_HOME: opts.home,
      AFTERMATH_AUTH_URL: "none",
      ...opts.env,
    },
  });
}

export async function launchBoardApp(opts = {}) {
  return launchApp(opts);
}

export function scratchHome(name) {
  return \`/tmp/\${name}\`;
}
`;
const BOARD_HELPER = `import { launchBoardApp } from "./launch";
export async function launchBoard(page) {
  return launchBoardApp({ home: page });
}
`;
/** Twelve specs launching the app (two through helpers/board), one pointing it at a fake auth Worker, one using scratchHome. */
const LAUNCH_SPECS = [
  { name: "phase-1.spec.ts", source: `import { launchApp } from "./helpers/launch";\ntest.beforeAll(() => launchApp());\ntest("boots", () => {});\n` },
  ...Array.from({ length: 9 }, (_, i) => ({
    name: `screen-${i}.spec.ts`,
    source: `import { launchApp } from "./helpers/launch";\ntest("opens ${i}", () => { launchApp(); });\ntest("other ${i}", () => { launchApp(); });\n`,
  })),
  ...[0, 1].map((i) => ({
    name: `board-${i}.spec.ts`,
    source: `import { launchBoard } from "./helpers/board";\ntest("board ${i}", () => { launchBoard(); });\n`,
  })),
  {
    name: "sign-in.spec.ts",
    source: `import { launchApp, scratchHome } from "./helpers/launch";\ntest("signs in", () => { launchApp({ env: { AFTERMATH_AUTH_URL: worker.url } }); });\ntest("signed out", () => { launchApp(); });\ntest("home", () => { scratchHome("x"); });\n`,
  },
];
const LAUNCH_HELPERS = [
  { name: "launch.ts", source: LAUNCH_HELPER },
  { name: "board.ts", source: BOARD_HELPER },
];

test("regression: a line added to the launch helper runs the smoke set and the specs using the changed part, not every spec that launches", () => {
  // 2026-12-15: the auth URL card added `AFTERMATH_AUTH_URL: "none",` to launchApp's env and
  // selected 933 of the suite's 993 tests.
  const patch = `@@ -6,0 +7 @@ export async function launchApp(opts = {}) {
+      AFTERMATH_AUTH_URL: "none",
`;
  assert.deepEqual(changedPartTokens(patch, ["launchApp"]), ["none", "AFTERMATH_AUTH_URL"]);
  const s = selectSpecs({
    changed: [change("e2e/helpers/launch.ts", LAUNCH_HELPER, patch)],
    specs: LAUNCH_SPECS,
    helpers: LAUNCH_HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      ["phase-1.spec.ts", null],
      ["sign-in.spec.ts", ["signs in"]],
    ],
  );
  assert.match(s.run.find((r) => r.name === "phase-1.spec.ts").why[0], /^smoke set \(helpers\/launch changed in launchApp, which 13 specs use\)$/);
  assert.match(s.run.find((r) => r.name === "sign-in.spec.ts").tests[0].why[0], /^names AFTERMATH_AUTH_URL, on the changed lines of helpers\/launch/);
  assert.ok(
    selectionNotes(s).some((n) => /^Narrowed: helpers\/launch changed in launchApp, which 13 specs use: not every user re-runs; the smoke set runs, and the specs naming what the changed lines name \(AFTERMATH_AUTH_URL\)\.$/.test(n)),
  );
});

test("review: a shared helper the smoke set never runs still has a sample of its users run the change", () => {
  // Review of 2026-12-15: openBoardViaKey's key changed ("Meta+KeyB" → "Meta+KeyK"), 59 specs use
  // it, phase-1 does not: only phase-1 ran, and nothing ran the changed function.
  const BOARD_SRC = `export async function openBoardViaKey(page) {
  await page.keyboard.press("Meta+KeyK");
}
`;
  const specs = [
    { name: "phase-1.spec.ts", source: `import { launchApp } from "./helpers/launch";\ntest.beforeAll(() => launchApp());\ntest("boots", () => {});\n` },
    ...Array.from({ length: 10 }, (_, i) => ({
      name: `board-${String(i).padStart(2, "0")}.spec.ts`,
      source: `import { openBoardViaKey } from "./helpers/board";\n${Array.from({ length: i === 7 ? 1 : 2 }, (_, j) => `test("b${i} ${j}", () => { openBoardViaKey(); });`).join("\n")}\ntest("b${i} other", () => {});\n`,
    })),
  ];
  const s = selectSpecs({
    changed: [change("e2e/helpers/board.ts", BOARD_SRC, `@@ -2 +2 @@ export async function openBoardViaKey(page) {\n-  await page.keyboard.press("Meta+KeyB");\n+  await page.keyboard.press("Meta+KeyK");\n`)],
    specs,
    helpers: [{ name: "board.ts", source: BOARD_SRC }, ...LAUNCH_HELPERS],
    captureBrowserInstalled: true,
  });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]).sort(),
    [
      ["board-00.spec.ts", ["b0 0", "b0 1"]],
      ["board-01.spec.ts", ["b1 0", "b1 1"]],
      ["board-07.spec.ts", ["b7 0"]],
      ["phase-1.spec.ts", null],
    ],
  );
  assert.match(s.run.find((r) => r.name === "board-07.spec.ts").tests[0].why[0], /^a sample of openBoardViaKey's users \(helpers\/board changed; the smoke set does not run it\)$/);
  assert.ok(
    selectionNotes(s).some((n) => /so a sample of the users does \(openBoardViaKey: board-07\.spec\.ts, board-00\.spec\.ts, board-01\.spec\.ts\)\.$/.test(n)),
    selectionNotes(s).join("\n"),
  );
});

test("a change to a part of a shared helper few specs use still selects those specs' tests", () => {
  const patch = `@@ -18 +18 @@ export function scratchHome(name) {
-  return \`/var/\${name}\`;
+  return \`/tmp/\${name}\`;
`;
  const s = selectSpecs({
    changed: [change("e2e/helpers/launch.ts", LAUNCH_HELPER, patch)],
    specs: LAUNCH_SPECS,
    helpers: LAUNCH_HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.run.map((r) => [r.name, r.tests?.map((t) => t.title) ?? null]), [["sign-in.spec.ts", ["home"]]]);
  // A wrapper few specs reach: its users run, through the helper wrapping it.
  const wrapper = `@@ -14 +14 @@ export async function launchBoardApp(opts = {}) {
-  return launchApp({ ...opts });
+  return launchApp(opts);
`;
  const w = selectSpecs({
    changed: [change("e2e/helpers/launch.ts", LAUNCH_HELPER, wrapper)],
    specs: LAUNCH_SPECS,
    helpers: LAUNCH_HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(w.run.map((r) => r.name).sort(), ["board-0.spec.ts", "board-1.spec.ts"]);
});

// ---------------------------------------------------------------- the reason shown

test("a selection over 60 % of the suite names the changed files that bring it in, and still never takes the whole-suite slot", () => {
  const specs = Array.from({ length: 5 }, (_, i) => ({
    name: `s${i}.spec.ts`,
    source: `import { addProject } from "./helpers/project";\ntest.beforeEach(() => addProject());\ntest("t", () => {});\n`,
  }));
  specs.push({ name: "phase-1.spec.ts", source: 'test("boots", () => {});' });
  const patch = `@@ -4 +4 @@ export async function addProject(page, repo) {
-  await page.getByTestId("project-row").click();
+  await page.getByTestId("rail-project").click();
`;
  const s = selectSpecs({
    changed: [change("e2e/helpers/project.ts", PROJECT_HELPER, patch)],
    specs,
    helpers: HELPERS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.whole, []);
  assert.deepEqual(s.triggers, [{ path: "e2e/helpers/project.ts", tests: 5 }]);
  // Two tiers (2026-12-15): a card's run is never in the whole-suite slot, however much it affects.
  assert.deepEqual(wholeSuiteSlotReasons(s), []);
  assert.ok(
    selectionNotes(s).some((n) =>
      n.endsWith("in a test slot (a card never takes the whole-suite slot). Most of it comes from: e2e/helpers/project.ts (5 tests)."),
    ),
  );
});
