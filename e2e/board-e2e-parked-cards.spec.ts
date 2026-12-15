import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-13 (Harness: UI-only changes trigger the whole e2e suite): the four UI v2 cards parked in
 * Backlog because their Test runs were planned as whole-suite runs (`board-plan.json`
 * `"wholeSuite":true`, ~850 of ~870 tests). This plays the board's Test-stage selection
 * (`scripts/board-e2e/select.mjs`, as `scripts/board-e2e.mjs` calls it) over each card's real
 * change, read from git at the commits measured that day, and checks what its plan and report say:
 * an affected-tests run (no whole-suite slot), with the reason a boot file or a shared UI file did
 * not trigger the whole suite in the report's notes. Sidebar panel v2 rewrites `addProject` (the
 * helper most tests open a project with), so its affected tests are most of the suite: since
 * 2026-12-15 (two tiers) it runs a capped subset within the card's budget, never the whole-suite
 * slot, and says so.
 *
 * No app: the selection is the change. A card's commits that are gone from this clone (garbage
 * collected after a rebase) skip that card, with the reason.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface Selection {
  readonly whole: ReadonlyArray<string>;
  readonly run: ReadonlyArray<{
    readonly name: string;
    readonly count: number;
    readonly why: ReadonlyArray<string>;
    readonly tests: ReadonlyArray<{ readonly title: string }> | null;
  }>;
  readonly suite: { readonly tests: number };
  readonly smoke: boolean;
  /** Set when the affected tests were over the card's budget and were capped. */
  readonly budget: {
    readonly tests: number;
    readonly affected: number;
    readonly ran: number;
    readonly smoke: ReadonlyArray<string>;
    readonly cut: ReadonlyArray<{ readonly name: string }>;
  } | null;
}
interface Select {
  readonly CARD_TEST_BUDGET: number;
  readonly SMOKE_SPECS: ReadonlyArray<string>;
  selectSpecs(input: Record<string, unknown>): Selection;
  selectionNotes(s: Selection): string[];
  wholeSuiteSlotReasons(s: Selection): string[];
  overShare(s: Selection): boolean;
  testCount(s: Selection): number;
  isRelevantPath(path: string): boolean;
}
const loadSelect = async (): Promise<Select> =>
  (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/select.mjs")).href)) as Select;

const git = (args: ReadonlyArray<string>, input?: string): Buffer =>
  execFileSync("git", ["-C", ROOT, ...args], { maxBuffer: 1 << 30, ...(input === undefined ? {} : { input }) });
const gitText = (args: ReadonlyArray<string>): string => git(args).toString("utf8");
const hasCommit = (sha: string): boolean => {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

/** Many files of a commit in one `git cat-file --batch`: path → text (null: not in that commit). */
function readFiles(sha: string, paths: ReadonlyArray<string>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (paths.length === 0) return out;
  const buf = git(["cat-file", "--batch"], paths.map((p) => `${sha}:${p}`).join("\n") + "\n");
  let at = 0;
  for (const path of paths) {
    const nl = buf.indexOf(10, at);
    const header = buf.subarray(at, nl).toString("utf8");
    at = nl + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
      out.set(path, null);
      continue;
    }
    const size = Number(header.split(" ")[2]);
    out.set(path, buf.subarray(at, at + size).toString("utf8"));
    at += size + 1;
  }
  return out;
}

const listFiles = (sha: string, dir: string): string[] =>
  gitText(["ls-tree", "-r", "--name-only", sha, "--", dir]).split("\n").filter(Boolean);

/** The selection `scripts/board-e2e.mjs` makes for the change base..tip (the capture browser present). */
function selectionAt(sel: Select, base: string, tip: string): Selection {
  const changedPaths = gitText(["diff", "--name-only", base, tip]).split("\n").filter(Boolean);
  const relevant = changedPaths.filter((p) => sel.isRelevantPath(p));
  const now = readFiles(tip, relevant);
  const changed = changedPaths.map((path) =>
    sel.isRelevantPath(path)
      ? { path, source: now.get(path) ?? null, patch: gitText(["diff", "-U0", base, tip, "--", path]) || null }
      : { path, source: null, patch: null },
  );
  const specPaths = listFiles(tip, "e2e").filter((p) => /^e2e\/[^/]+\.spec\.ts$/.test(p)).sort();
  const helperPaths = listFiles(tip, "e2e/helpers")
    .filter((p) => /^e2e\/helpers\/[^/]+\.(ts|mts|mjs|js|cjs)$/.test(p) && !p.endsWith(".d.mts"))
    .sort();
  const webPaths = listFiles(tip, "apps/web/src").filter(
    (p) => /\.(tsx?|mts)$/.test(p) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(p) && !p.includes("/node_modules/") && !p.includes("/dist/"),
  );
  const files = readFiles(tip, [...specPaths, ...helperPaths, ...webPaths]);
  return sel.selectSpecs({
    changed,
    specs: specPaths.map((p) => ({ name: p.slice("e2e/".length), source: files.get(p) ?? "" })),
    helpers: helperPaths.map((p) => ({ name: p.slice("e2e/helpers/".length), source: files.get(p) ?? "" })),
    sources: webPaths.map((path) => ({ path, source: files.get(path) ?? "" })),
    captureBrowserInstalled: true,
  });
}

/** Each parked card's change as measured on 2026-12-13: its branch point and its tip. */
const PARKED = [
  {
    card: "Join a shared board",
    base: "0454605067f03e8b2f5de05a9caf0a2ebc77c008",
    tip: "39f0a86f5cb356a7ba832ec030859f51eede9772",
    narrowed: [/^Narrowed: packages\/server\/src\/http\.ts \(the server's HTTP entry\) changed by additions only/],
  },
  {
    card: "Sign in screens",
    base: "0454605067f03e8b2f5de05a9caf0a2ebc77c008",
    tip: "a8fd531c5a7fae30adfef804ff27219177b05f89",
    narrowed: [
      /^Narrowed: apps\/desktop\/src\/main\.ts \(the desktop main process\) changed by additions only/,
      /^Narrowed: apps\/desktop\/src\/preload\.ts \(the desktop preload\) changed by additions only/,
      /^Narrowed: apps\/web\/src\/components\/ui\/icon\.tsx changed, but no component it renders did/,
    ],
  },
  {
    card: "Skills and Plugins",
    base: "4d54e7f7b89bea3204768f398d6b10f456a11e4d",
    tip: "c90a9f8090e1d9ba612942b699f3558ceaa6edcf",
    narrowed: [
      /^Narrowed: packages\/server\/src\/http\.ts \(the server's HTTP entry\) changed by additions only/,
      /^Narrowed: apps\/web\/src\/components\/ui\/icon-names\.ts changed, but no component it renders did/,
    ],
  },
] as const;

for (const p of PARKED) {
  test(`parked card "${p.card}": an affected-tests plan, with the reason the boot or shared UI file did not trigger the whole suite`, async () => {
    test.skip(!hasCommit(p.base) || !hasCommit(p.tip), `the card's commits (${p.tip.slice(0, 10)}) are not in this clone`);
    const sel = await loadSelect();
    const s = selectionAt(sel, p.base, p.tip);
    // board-plan.json: `wholeSuite` is a whole-suite reason or a selection over 60 % of the suite.
    expect(s.whole, "no whole-suite reason").toEqual([]);
    expect(sel.overShare(s), "not over 60 % of the suite").toBe(false);
    expect(sel.wholeSuiteSlotReasons(s)).toEqual([]);
    expect(s.smoke).toBe(false);
    expect(sel.testCount(s)).toBeLessThan(s.suite.tests * 0.25);
    const notes = sel.selectionNotes(s);
    expect(notes[0]).toMatch(/^Ran only the tests this change affects: \d+ of the suite's \d+ tests/);
    for (const re of p.narrowed) expect(notes.some((n) => re.test(n)), `${re}\n${notes.join("\n")}`).toBe(true);
    // Main red 2026-12-15: `isIconName`'s `(ICON_NAMES as readonly string[]).includes(name)` was read
    // as the table being passed on, so new icon names re-ran every screen rendering an icon. A narrowed
    // shared UI file selects no screen by what it renders (only the UI audit).
    for (const r of s.run)
      for (const w of r.why)
        expect(w, `${r.name}: ${w}`).not.toMatch(/^renders <\w+> \(components\/ui\/icon(?:-names)?\.tsx? changed\)/);
  });
}

test('parked card "Sidebar panel v2": no whole-suite slot; over the card\'s budget, it runs a capped subset and says so', async () => {
  const base = "bab0d5df66ff00135da71dda14627e2f52f97a40";
  const tip = "c6276ac97106c91b017221af462d2e9b14870bb1";
  test.skip(!hasCommit(base) || !hasCommit(tip), `the card's commits (${tip.slice(0, 10)}) are not in this clone`);
  const sel = await loadSelect();
  const s = selectionAt(sel, base, tip);
  expect(s.whole, "an affected-tests selection: no whole-suite reason").toEqual([]);
  // It rewrites addProject, which most tests open a project with. Two tiers (2026-12-15): a card
  // never takes the whole-suite slot; its affected tests are capped to its budget (the users of
  // the changed helper first, then the smoke set), and the report says what was left to main.
  expect(sel.wholeSuiteSlotReasons(s)).toEqual([]);
  // Every spec of the run besides the smoke set is pinned by the change: it uses the changed helper,
  // or it is one of the card's own changed specs.
  expectCappedWithSmoke(sel, s, /helpers\/project changed|test changed|spec changed|uses changed/);
});

/**
 * A capped card run: within the budget, the smoke set whole, every other spec there because the
 * change pins it (`pinnedWhy`: it uses the changed helper, or the card changed it), the cut
 * recorded, and the report's note saying so.
 */
function expectCappedWithSmoke(sel: Select, s: Selection, pinnedWhy: RegExp): void {
  expect(s.budget, "cut to the card's budget").not.toBeNull();
  const budget = s.budget!;
  expect(budget.tests).toBe(sel.CARD_TEST_BUDGET);
  expect(budget.affected, "the affected tests were over the budget").toBeGreaterThan(sel.CARD_TEST_BUDGET);
  expect(sel.testCount(s)).toBeLessThanOrEqual(sel.CARD_TEST_BUDGET);
  expect(budget.ran).toBe(sel.testCount(s));
  expect(budget.cut.length, "what was left out is listed").toBeGreaterThan(0);
  expect(budget.smoke).toEqual([...sel.SMOKE_SPECS]);
  for (const name of sel.SMOKE_SPECS) {
    const smoke = s.run.find((r) => r.name === name);
    expect(smoke, `${name} runs`).toBeDefined();
    expect(smoke!.tests, `${name} runs whole`).toBeNull();
  }
  for (const r of s.run.filter((x) => !sel.SMOKE_SPECS.includes(x.name)))
    expect(r.why.some((w) => pinnedWhy.test(w)), `${r.name}: ${r.why.join("; ")}`).toBe(true);
  const notes = sel.selectionNotes(s);
  const note = notes.find((n) => n.startsWith("Over the card's test budget"));
  expect(note, notes.join("\n")).toBeDefined();
  expect(note).toContain(`the affected tests are ${budget.affected}`);
  expect(note).toContain(`then the smoke set (${sel.SMOKE_SPECS.join(", ")})`);
  expect(note).toContain("the whole suite runs on main in the next batch after the merge");
  expect(notes.some((n) => /(?<!never )takes the whole-suite slot/.test(n)), "no note says it takes the whole-suite slot").toBe(false);
}

test('the auth URL card (94830244): a change in e2e/helpers/launch.ts runs a capped subset with the smoke set, not 933 tests in the whole-suite slot', async () => {
  const base = "3cbc2bf171b9b90b2ab060fb3b2df3526406c2de";
  const tip = "de65c2cd0ac065af39228446d612d1ec942cc667";
  test.skip(!hasCommit(base) || !hasCommit(tip), `the card's commits (${tip.slice(0, 10)}) are not in this clone`);
  const sel = await loadSelect();
  const s = selectionAt(sel, base, tip);
  expect(s.whole).toEqual([]);
  expect(sel.wholeSuiteSlotReasons(s)).toEqual([]);
  // Besides the smoke set, every spec of the run uses the changed launch helper (directly or through another helper).
  expectCappedWithSmoke(sel, s, /helpers\/launch changed/);
});
