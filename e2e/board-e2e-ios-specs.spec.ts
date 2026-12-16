import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * Harness 2026-12-16 (AFT-544): cards changing only the iPhone app (AFT-534: apps/ios/App/Views,
 * App/DesignSystem, AftermathDesign; AFT-537) got "No test maps to this change; ran the smoke set"
 * from board_run_e2e and the Test stage, so e2e/ios/iphone-sim.spec.ts (the simulator flows and the
 * light/dark snapshots their Done needs) never ran. This plays the board's Test-stage selection
 * (`scripts/board-e2e/select.mjs` and `rerun.mjs`, as `scripts/board-e2e.mjs` calls them) over the
 * real e2e specs on disk, checks that Playwright's device lane takes the selected iPhone spec, and
 * runs the board-e2e unit tests the review asked for.
 *
 * No app: the selection is the change.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E = join(ROOT, "e2e");
const IOS_APP_SPEC = "ios/iphone-sim.spec.ts";

interface RunEntry {
  readonly name: string;
  readonly tests: ReadonlyArray<{ readonly title: string }> | null;
  readonly count: number;
}
interface Selection {
  readonly run: ReadonlyArray<RunEntry>;
  readonly smoke: boolean;
  readonly whole: ReadonlyArray<string>;
  readonly suite: { readonly specs: number };
}
interface Select {
  readonly SMOKE_SPECS: ReadonlyArray<string>;
  selectSpecs(input: Record<string, unknown>): Selection;
  grepOf(s: Selection): string | null;
  testBlocksOf(source: string): { blocks: ReadonlyArray<{ title: string }> };
}
interface Rerun {
  rerunSelection(fromMain: Selection, tests: string[], opts: Record<string, unknown>): Selection;
  specNameOf(names: string[]): (spec: string) => string;
}
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, "scripts/board-e2e", file)).href)) as T;

/** The specs as `scripts/board-e2e.mjs` lists them: the suite's, and the iPhone app's as `ios/<file>`. */
const suiteSpecs = () =>
  readdirSync(E2E)
    .filter((f) => f.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(E2E, name), "utf8") }));
const iosSpecs = () =>
  readdirSync(join(E2E, "ios"))
    .filter((f) => f.endsWith(".spec.ts"))
    .sort()
    .map((f) => ({ name: `ios/${f}`, source: readFileSync(join(E2E, "ios", f), "utf8") }));

const swift = (path: string) => ({ path, source: null, patch: null });
const select = (sel: Select, changed: ReadonlyArray<Record<string, unknown>>) =>
  sel.selectSpecs({ changed, specs: suiteSpecs(), iosSpecs: iosSpecs(), helpers: [], sources: [], captureBrowserInstalled: true });

test("an iPhone views-only change (AFT-534) runs ios/iphone-sim.spec.ts whole, not the smoke set", async () => {
  const sel = await load<Select>("select.mjs");
  const s = select(sel, [
    swift("apps/ios/App/Views/ThreadsView.swift"),
    swift("apps/ios/App/DesignSystem/Card.swift"),
    swift("apps/ios/AftermathDesign/Sources/AftermathDesign/Theme.swift"),
  ]);
  expect(s.smoke, "not the smoke set").toBe(false);
  expect(s.whole).toEqual([]);
  expect(s.run.map((r) => [r.name, r.tests])).toEqual([[IOS_APP_SPEC, null]]);
  const titles = sel.testBlocksOf(readFileSync(join(E2E, IOS_APP_SPEC), "utf8")).blocks.map((b) => b.title);
  expect(titles).toContain("ios-sim-ui-snapshots");
  expect(s.run[0]!.count).toBe(titles.length);
  // The iPhone specs never count toward the suite's size.
  expect(s.suite.specs).toBeLessThanOrEqual(suiteSpecs().length);
});

test("a change to the iPhone spec itself (AFT-537) runs it; a web change naming its test ids does not", async () => {
  const sel = await load<Select>("select.mjs");
  const source = readFileSync(join(E2E, IOS_APP_SPEC), "utf8");
  const own = select(sel, [{ path: `e2e/${IOS_APP_SPEC}`, source, patch: null }]);
  expect(own.run.map((r) => r.name)).toEqual([IOS_APP_SPEC]);
  const web = select(sel, [
    { path: "apps/web/src/settings/remote.tsx", source: '<Switch testId="remote-access-switch" />', patch: null },
    swift("apps/ios/README.md"),
  ]);
  expect(web.run.map((r) => r.name)).not.toContain(IOS_APP_SPEC);
});

test("AftermathKit and account changes also run the iPhone spec written for them", async () => {
  const sel = await load<Select>("select.mjs");
  const names = (changed: string) => select(sel, [swift(changed)]).run.map((r) => r.name).sort();
  expect(names("apps/ios/AftermathKit/Sources/AftermathKit/PickedFile.swift")).toEqual(
    ["ios/aftermathkit-anyfile.spec.ts", "ios/iphone-account-sign-in.spec.ts", IOS_APP_SPEC].sort(),
  );
  expect(names("apps/ios/App/Models/AccountModel.swift")).toEqual(["ios/iphone-account-sign-in.spec.ts", IOS_APP_SPEC].sort());
});

test("a failed iPhone test re-run after main moved keeps its ios/ name, so its grep matches Playwright's title", async () => {
  const sel = await load<Select>("select.mjs");
  const { rerunSelection, specNameOf } = await load<Rerun>("rerun.mjs");
  const all = [...suiteSpecs(), ...iosSpecs()];
  const sources = new Map(all.map((s) => [s.name, s.source]));
  const opts = {
    known: new Set(all.map((s) => s.name)),
    specOf: specNameOf(all.map((s) => s.name)),
    countOf: (name: string, tests: unknown[] | null) =>
      tests === null ? sel.testBlocksOf(sources.get(name) ?? "").blocks.length : tests.length,
  };
  // Reports name a test's spec by its file name.
  const s = rerunSelection(select(sel, []), ["iphone-sim.spec.ts › ios-sim-ui-snapshots"], opts);
  expect(s.run.map((r) => [r.name, r.count])).toEqual([[IOS_APP_SPEC, 1]]);
  expect(new RegExp(sel.grepOf(s) ?? "^$").test(`${IOS_APP_SPEC} ios-sim-ui-snapshots`)).toBe(true);
});

test("Playwright's device lane takes the selected iPhone spec; the functional lane leaves it out", () => {
  const list = (lane: string) => {
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", join(E2E, "playwright.config.ts"), IOS_APP_SPEC, "--list", "--pass-with-no-tests"],
      { cwd: E2E, encoding: "utf8", env: { ...process.env, AFTERMATH_E2E_LANE: lane, AFTERMATH_E2E_JSON_DIR: "" }, timeout: 120_000 },
    );
    return `${r.stdout ?? ""}${r.stderr ?? ""}`;
  };
  const device = list("device");
  expect(device).toContain(`${IOS_APP_SPEC}:`);
  expect(device).toContain("ios-sim-ui-snapshots");
  expect(list("functional")).not.toContain("ios-sim-ui-snapshots");
});

test("the board-e2e unit tests pass (node --test scripts/board-e2e/)", () => {
  test.setTimeout(10 * 60_000);
  // The unit tests build fake checkouts in the temp dir and resolve packages from there: a temp dir
  // inside this checkout (the Test stage's) finds its node_modules and fails them. So: a temp dir
  // outside any checkout, and none of the board's or Playwright's own run settings.
  const tmp = mkdtempSync(join(realpathSync("/tmp"), "board-e2e-unit-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AFTERMATH_|E2E_|PLAYWRIGHT_|PW_|TEST_|NODE_OPTIONS$|NODE_PATH$)/.test(k)),
  );
  let r;
  try {
    r = spawnSync(process.execPath, ["--test", "scripts/board-e2e/"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...env, TMPDIR: `${tmp}/` },
      timeout: 9 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const count = (label: string) => Number(new RegExp(`ℹ ${label} (\\d+)`).exec(out)?.[1] ?? "-1");
  expect(count("fail"), out.slice(-4000)).toBe(0);
  expect(count("pass")).toBeGreaterThanOrEqual(216);
  expect(r.status).toBe(0);
});

/** A git checkout outside this one (`/tmp`): the board's script, the real specs, one iPhone view. */
function scratchCheckout(): string {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "board-e2e-ios-dry-"));
  for (const rel of ["scripts/board-e2e.mjs", "scripts/board-e2e", "e2e/ios", "e2e/helpers", "e2e/quarantine.json", VIEW])
    cpSync(join(ROOT, rel), join(dir, rel), { recursive: true });
  for (const f of readdirSync(E2E).filter((n) => n.endsWith(".spec.ts"))) cpSync(join(E2E, f), join(dir, "e2e", f));
  mkdirSync(join(dir, "e2e", "fixtures"), { recursive: true });
  // As in a card worktree: this checkout's Playwright (the capture browser's revision) and its
  // capture browser (the board copies the main checkout's in before it selects).
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  if (existsSync(join(E2E, ".browsers"))) symlinkSync(join(E2E, ".browsers"), join(dir, "e2e", ".browsers"));
  return dir;
}
const VIEW = "apps/ios/App/Views/ThreadsView.swift";

test("a dry run of board-e2e on an apps/ios/App/Views change selects ios/iphone-sim.spec.ts whole, not the smoke set", () => {
  test.setTimeout(3 * 60_000);
  const dir = scratchCheckout();
  try {
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(r.status, `git ${args.join(" ")}: ${r.stderr}`).toBe(0);
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "card");
    // The AFT-534 card: a view of the Chats list changes, nothing else.
    appendFileSync(join(dir, VIEW), "\n// Calm redesign: the Chats list\n");
    git("commit", "-q", "-am", "the card's change");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(AFTERMATH_|E2E_|PLAYWRIGHT_|PW_|TEST_|NODE_OPTIONS$|NODE_PATH$)/.test(k)),
    );
    const r = spawnSync(process.execPath, ["scripts/board-e2e.mjs", "--dry-run", "--base", "main"], {
      cwd: dir,
      encoding: "utf8",
      env,
      timeout: 2 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const out = r.stdout ?? "";
    expect(r.status, `${r.stderr}\n${out.slice(-2000)}`).toBe(0);
    const plan = JSON.parse(out.slice(out.indexOf("\n{") + 1)) as Selection & { changed: string[] };
    expect(plan.changed).toEqual([VIEW]);
    expect(out).not.toMatch(/No test maps to this change/);
    if (!existsSync(join(E2E, ".browsers"))) {
      // The spec signs in through the capture browser: without it, it is listed as skipped, with why.
      expect((plan as unknown as { skipped: Array<{ name: string; reason: string }> }).skipped).toContainEqual(
        expect.objectContaining({ name: IOS_APP_SPEC, reason: expect.stringMatching(/capture browser/) }),
      );
      return;
    }
    expect(plan.smoke, "not the smoke set").toBe(false);
    expect(plan.run.map((x) => [x.name, x.tests])).toEqual([[IOS_APP_SPEC, null]]);
    expect(out).toContain(`run   ${IOS_APP_SPEC} whole`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
