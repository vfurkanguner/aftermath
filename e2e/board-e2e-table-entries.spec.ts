import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-14 (Follow-ups: Harness: UI-only changes trigger the whole e2e suite): an entry added to
 * a literal table in a shared UI component is inert (only the UI audit runs) only when the module
 * looks the table up by key. A table the module iterates (`TABS.map`, `...TABS`) renders the new
 * entry, so the screens that render that component are re-run. This plays the board's Test-stage
 * selection (`scripts/board-e2e/select.mjs`, as `scripts/board-e2e.mjs` calls it) over such a
 * change and checks its plan and its report notes.
 *
 * No app: the selection is the change.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface Selection {
  readonly whole: ReadonlyArray<string>;
  readonly run: ReadonlyArray<{ readonly name: string }>;
}
interface Select {
  readonly AUDIT_SPEC: string;
  selectSpecs(input: Record<string, unknown>): Selection;
  selectionNotes(s: Selection): string[];
  changedNamesOf(source: string, patch: string): string[] | null;
}
const loadSelect = async (): Promise<Select> =>
  (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/select.mjs")).href)) as Select;

const TAB_BAR = "apps/web/src/components/ui/tab-bar.tsx";
const RENDER = "TABS.map((t) => <a key={t}>{t}</a>)";
const tabBar = (render: string): string => `export const TABS = [
  "home",
  "skills",
];

export function TabBar() {
  return <nav>{${render}}</nav>;
}
`;
/** The change: a new tab, `"skills"`, in the table (as `git diff -U0` gives it). */
const NEW_TAB = `@@ -2,0 +3 @@ export const TABS = [
+  "skills",
`;
const SOURCES = [
  {
    path: "apps/web/src/shell/home.tsx",
    source: `import { TabBar } from "@/components/ui/tab-bar";\nexport const Home = () => <TabBar data-testid="home-tabs" />;\n`,
  },
];
const spec = (name: string, body: string) => ({ name, source: `import { launch } from "./helpers/launch";\n${body}` });

function selectionFor(sel: Select, render: string): Selection {
  const source = tabBar(render);
  return sel.selectSpecs({
    changed: [{ path: TAB_BAR, source, patch: NEW_TAB }],
    specs: [
      spec("phase-1.spec.ts", 'test("boots", () => {});'),
      spec("home-tabs.spec.ts", 'test("shows every tab", () => { getByTestId("home-tabs"); });'),
      spec("other.spec.ts", 'test("other", () => {});'),
      spec(sel.AUDIT_SPEC, 'test("every screen", () => {});'),
    ],
    helpers: [],
    sources: [{ path: TAB_BAR, source }, ...SOURCES],
    captureBrowserInstalled: true,
  });
}

for (const render of [RENDER, "[TABS[0], ...TABS]", "Object.keys(TABS)"]) {
  test(`a new tab in a table the tab bar iterates (${render}) re-runs the screen that renders the tab bar`, async () => {
    const sel = await loadSelect();
    expect(sel.changedNamesOf(tabBar(render), NEW_TAB)?.sort()).toEqual(["TABS", "TabBar"]);
    const s = selectionFor(sel, render);
    expect(s.whole, "an affected-tests selection: no whole-suite reason").toEqual([]);
    expect(s.run.map((r) => r.name).sort()).toEqual([sel.AUDIT_SPEC, "home-tabs.spec.ts"].sort());
    const notes = sel.selectionNotes(s);
    expect(notes.some((n) => /tab-bar\.tsx changed, but no component it renders did/.test(n)), notes.join("\n")).toBe(false);
  });
}

test("a new entry in a table the tab bar only looks up by key runs the UI audit alone, and says why", async () => {
  const sel = await loadSelect();
  const render = "TABS[0]";
  expect(sel.changedNamesOf(tabBar(render), NEW_TAB)).toEqual([]);
  const s = selectionFor(sel, render);
  expect(s.whole).toEqual([]);
  expect(s.run.map((r) => r.name)).toEqual([sel.AUDIT_SPEC]);
  const notes = sel.selectionNotes(s);
  expect(
    notes.some((n) => /^Narrowed: apps\/web\/src\/components\/ui\/tab-bar\.tsx changed, but no component it renders did \(only new table entries/.test(n)),
    notes.join("\n"),
  ).toBe(true);
});
