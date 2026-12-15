import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-15 (Board tests: pick specs by what actually renders the changed component, not by shared
 * helpers): one line added to launchApp's env (`AFTERMATH_AUTH_URL: "none"`) selected 933 of the
 * suite's 993 tests for the auth URL card, and a new Button size selected every screen with a
 * button. This plays the board's Test-stage selection (`scripts/board-e2e/select.mjs`, as
 * `scripts/board-e2e.mjs` calls it) over those changes against this repo's own specs, helpers and
 * web app, and checks the plan and the report notes:
 * - a line of a helper nearly every spec reaches runs the smoke set and the specs naming what the
 *   changed lines name, not every spec that launches;
 * - a shared helper the smoke set never runs (openBoardViaKey) still has a few of its users run it;
 * - a variant added to Button's cva table runs only the elements asking for it; a new default
 *   (`defaultVariants`) re-runs every screen with a button.
 *
 * No app: the selection is the change.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface Run {
  readonly name: string;
  readonly why: ReadonlyArray<string>;
  readonly tests: ReadonlyArray<{ readonly title: string; readonly why: ReadonlyArray<string> }> | null;
  readonly count: number;
}
interface Selection {
  readonly whole: ReadonlyArray<string>;
  readonly run: ReadonlyArray<Run>;
  readonly suite: { readonly tests: number };
}
interface Select {
  readonly AUDIT_SPEC: string;
  readonly SMOKE_SPECS: ReadonlyArray<string>;
  readonly SHARED_SAMPLE_SPECS: number;
  selectSpecs(input: Record<string, unknown>): Selection;
  selectionNotes(s: Selection): string[];
  testCount(s: Selection): number;
  addedVariants(source: string, patch: string): string[] | null;
}
const loadSelect = async (): Promise<Select> =>
  (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/select.mjs")).href)) as Select;

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const specs = () =>
  readdirSync(join(ROOT, "e2e"))
    .filter((f) => f.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({ name, source: read(`e2e/${name}`) }));
const helpers = () =>
  readdirSync(join(ROOT, "e2e/helpers"))
    .filter((f) => /\.(ts|mts|mjs|js|cjs)$/.test(f) && !f.endsWith(".d.mts"))
    .sort()
    .map((name) => ({ name, source: read(`e2e/helpers/${name}`) }));
function webSources(): Array<{ path: string; source: string }> {
  const out: Array<{ path: string; source: string }> = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(ROOT, rel))) {
      const path = `${rel}/${name}`;
      if (statSync(join(ROOT, path)).isDirectory()) {
        if (name !== "node_modules" && name !== "dist") walk(path);
      } else if (/\.(tsx?|mts)$/.test(name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) out.push({ path, source: read(path) });
    }
  };
  walk("apps/web/src");
  return out;
}
/** The 1-based line of the file holding `text` (the test fails when it is gone). */
function lineOf(source: string, text: string): number {
  const at = source.split("\n").findIndex((l) => l.includes(text));
  expect(at, `"${text}" is in the file`).toBeGreaterThanOrEqual(0);
  return at + 1;
}
/** A diff (`git diff -U0`) adding line `n` of the file now. */
const added = (source: string, n: number): string => `@@ -${n - 1},0 +${n} @@\n+${source.split("\n")[n - 1]}\n`;
const reasons = (r: Run): string[] => (r.tests === null ? [...r.why] : r.tests.flatMap((t) => [...t.why]));

test("a line added to launchApp's env runs the smoke set and the specs naming that variable, not every spec that launches", async () => {
  const sel = await loadSelect();
  const path = "e2e/helpers/launch.ts";
  const source = read(path);
  const s = sel.selectSpecs({
    changed: [{ path, source, patch: added(source, lineOf(source, 'AFTERMATH_AUTH_URL: "none",')) }],
    specs: specs(),
    helpers: helpers(),
    captureBrowserInstalled: true,
  });
  expect(s.whole).toEqual([]);
  // Before: 933 of 993 tests (94 %). The smoke set and the few specs setting AFTERMATH_AUTH_URL.
  expect(sel.testCount(s) / s.suite.tests, `${sel.testCount(s)} of ${s.suite.tests} tests`).toBeLessThan(0.3);
  for (const name of sel.SMOKE_SPECS) {
    const smoke = s.run.find((r) => r.name === name);
    expect(smoke, `${name} runs`).toBeDefined();
    expect(smoke?.tests, `${name} runs whole`).toBeNull();
    expect(smoke?.why.join("; ")).toMatch(/smoke set \(helpers\/launch changed in launchApp, which \d+ specs use\)/);
  }
  // Every other spec is there because it names what the changed line names.
  for (const r of s.run.filter((x) => !sel.SMOKE_SPECS.includes(x.name)))
    expect(reasons(r).join("; "), r.name).toMatch(/names AFTERMATH_AUTH_URL, on the changed lines of helpers\/launch/);
  const notes = sel.selectionNotes(s);
  expect(
    notes.some((n) => /^Narrowed: helpers\/launch changed in launchApp, which \d+ specs use: not every user re-runs; the smoke set runs/.test(n)),
    notes.join("\n"),
  ).toBe(true);
});

test("a shared helper the smoke set never runs (openBoardViaKey) has a few of its users run the change", async () => {
  const sel = await loadSelect();
  const path = "e2e/helpers/board.ts";
  const before = read(path);
  const n = lineOf(before, '"Meta+KeyB"');
  const lines = before.split("\n");
  const old = lines[n - 1];
  lines[n - 1] = old.replace("Meta+KeyB", "Meta+KeyK");
  const source = lines.join("\n");
  const all = specs();
  const s = sel.selectSpecs({
    changed: [{ path, source, patch: `@@ -${n} +${n} @@\n-${old}\n+${lines[n - 1]}\n` }],
    specs: all,
    helpers: helpers().map((h) => (h.name === "board.ts" ? { ...h, source } : h)),
    captureBrowserInstalled: true,
  });
  const sampled = s.run.filter((r) => reasons(r).some((w) => /^a sample of openBoardViaKey's users/.test(w)));
  expect(sampled.length, s.run.map((r) => r.name).join(", ")).toBeGreaterThan(0);
  expect(sampled.length).toBeLessThanOrEqual(sel.SHARED_SAMPLE_SPECS);
  // Each sampled spec is one the dev build runs, not every user of the helper.
  for (const r of sampled) expect(all.some((x) => x.name === r.name), r.name).toBe(true);
  expect(s.run.length).toBeLessThanOrEqual(sel.SMOKE_SPECS.length + sel.SHARED_SAMPLE_SPECS);
  const notes = sel.selectionNotes(s);
  expect(notes.some((x) => /the smoke set does not run it, so a sample of the users does \(openBoardViaKey: /.test(x)), notes.join("\n")).toBe(true);
});

test("a size added to Button's variants runs only the elements asking for it; a new default runs every Button screen", async () => {
  const sel = await loadSelect();
  const path = "apps/web/src/components/ui/button.tsx";
  const source = read(path);
  const sources = webSources();
  const plan = (patch: string) =>
    sel.selectSpecs({ changed: [{ path, source, patch }], specs: specs(), helpers: helpers(), sources, captureBrowserInstalled: true });

  const rowLine = lineOf(source, 'row: "');
  expect(sel.addedVariants(source, added(source, rowLine))).toEqual(["row"]);
  const row = plan(added(source, rowLine));
  expect(row.run.some((r) => r.name === sel.AUDIT_SPEC)).toBe(true);
  for (const r of row.run.filter((x) => x.name !== sel.AUDIT_SPEC))
    for (const w of reasons(r).filter((x) => /^renders </.test(x))) expect(w, r.name).toMatch(/^renders <\w+> with variant row \(components\/ui\/button\.tsx changed\)/);
  expect(sel.selectionNotes(row).some((n) => /button\.tsx only adds variant\(s\) row: the screens rendering it with that variant re-run/.test(n))).toBe(true);

  // The same kind of line under defaultVariants is no new variant: every render without a size changes.
  const defaults = source.split("\n").findIndex((l) => /^\s*defaultVariants:\s*\{/.test(l)) + 1;
  expect(defaults, "Button has defaultVariants").toBeGreaterThan(0);
  const defaultEntry = source.split("\n").findIndex((l, i) => i >= defaults && /^\s*\w+:\s*"[^"]*",?\s*$/.test(l)) + 1;
  expect(sel.addedVariants(source, added(source, defaultEntry))).toBeNull();
  const all = plan(added(source, defaultEntry));
  expect(sel.testCount(all), `a new default (${sel.testCount(all)} tests) re-runs more than a new variant (${sel.testCount(row)})`).toBeGreaterThan(
    sel.testCount(row),
  );
});
