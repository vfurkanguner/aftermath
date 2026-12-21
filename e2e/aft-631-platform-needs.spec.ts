import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { LINUX_SPECS } from "./helpers/platforms.mjs";

/*
 * AFT-631: Aftermath's own checks and e2e specs say which need macOS and which run on Linux too.
 * Node only (no Electron), so it runs on both: it drives the real entry points a runner uses.
 * - the suite as a Linux machine lists it (Playwright with `process.platform` set to linux): only
 *   the specs `platforms.mjs` declares Linux-capable, never an Electron one;
 * - `node scripts/checks.mjs --list --os linux`: the Linux set and what is left to a Mac;
 * - the board's Test run on Linux: a Mac spec or Xcode check the change needs makes it fail, naming
 *   each, and the smoke fallback picks a Linux spec.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLAYWRIGHT = join(ROOT, "node_modules", ".bin", "playwright");

/** The caller's env without the board's run switches: a nested listing must write no report. */
const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AFTERMATH_E2E") && !k.startsWith("PLAYWRIGHT_JSON")) env[k] = v;
  return { ...env, ...extra };
};

/** The spec files Playwright lists for the functional lane, with `process.platform` set to `os`. */
const listedSpecs = (os: "darwin" | "linux"): string[] => {
  const dir = mkdtempSync(join(tmpdir(), "aft-631-"));
  try {
    const preload = join(dir, "platform.cjs");
    writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(os)} });\n`);
    const r = spawnSync(PLAYWRIGHT, ["test", "-c", "e2e/playwright.config.ts", "--list", "--reporter=list"], {
      cwd: ROOT,
      env: cleanEnv({ NODE_OPTIONS: `--require ${preload}`, AFTERMATH_E2E_LANE: "functional" }),
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    return [...new Set([...r.stdout.matchAll(/^\s+([\w./-]+\.spec\.ts):\d+:\d+/gm)].map((m) => m[1]!))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("platform-needs-linux-lists-only-the-linux-capable-specs", () => {
  test.setTimeout(400_000);
  const linux = listedSpecs("linux");
  expect(linux).toEqual(Object.keys(LINUX_SPECS).sort());
  expect(linux).not.toContain("phase-1.spec.ts");
  expect(linux).toContain("aft-631-platform-needs.spec.ts");
  // The same suite on macOS: the Electron specs are there, as before the change.
  const mac = listedSpecs("darwin");
  expect(mac).toContain("phase-1.spec.ts");
  for (const spec of linux) expect(mac).toContain(spec);
});

test("platform-needs-checks-cli-splits-linux-and-mac", () => {
  const r = spawnSync(process.execPath, ["scripts/checks.mjs", "--list", "--os", "linux"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  expect(r.status, r.stderr).toBe(0);
  const [onLinux, leftToMac] = r.stdout.split("Left to a Mac:");
  expect(onLinux).toContain("On Linux:");
  for (const id of ["typecheck", "lint", "unit-tests", "script-tests", "cloud-host-smoke", "actionlint"]) expect(onLinux).toMatch(new RegExp(`^  ${id}  `, "m"));
  for (const id of ["signing-tests", "device-helper-build", "package", "ios-simulator-build", "aftermathkit-swift-test"]) {
    expect(leftToMac).toMatch(new RegExp(`^  ${id}  .*needs macOS`, "m"));
    expect(onLinux).not.toMatch(new RegExp(`^  ${id}  `, "m"));
  }
  expect(r.stdout).toContain(`e2e specs: declared per spec in e2e/helpers/platforms.mjs (${Object.keys(LINUX_SPECS).length} run on Linux too`);

  // A run for another OS than this machine's is refused, never run half-way.
  const other = process.platform === "darwin" ? "linux" : "darwin";
  const refused = spawnSync(process.execPath, ["scripts/checks.mjs", "--os", other], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("use --list to see that OS's set");
});

interface Selection {
  readonly run: ReadonlyArray<{ readonly name: string }>;
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string; readonly wrongOs?: boolean }>;
}
interface Check {
  readonly id: string;
  readonly title: string;
  readonly os: readonly string[];
}
interface Select {
  selectSpecs(input: Record<string, unknown>): Selection;
  wrongOsResult(s: Selection, checks: readonly Check[], os: string): { status: string; titlePath: string[]; attempts: [{ error: { message: string } }] } | null;
}
interface Outside {
  readonly OUTSIDE_CHECKS: readonly Check[];
  runOutsideCheck(check: Check, opts: Record<string, unknown>): Promise<{ skipped?: string; wrongOs?: boolean }>;
}

test("platform-needs-linux-test-run-fails-on-mac-work-and-smokes-with-a-linux-spec", async () => {
  const select = (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/select.mjs")).href)) as Select;
  const outside = (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/outside-checks.mjs")).href)) as Outside;
  const specs = [
    { name: "phase-1.spec.ts", source: `test("boots", () => {});` },
    { name: "phase-6.spec.ts", source: `test("host", () => { getByTestId("toast-host"); });` },
    { name: "e2e-artifacts-untracked.spec.ts", source: `test("ignored", () => {});` },
  ];
  const changed = [{ path: "apps/web/src/shell/toast-host.tsx", source: `export const X = () => <div data-testid="toast-host" />;`, patch: null }];

  // A change to the Electron app, selected on a Linux machine: its spec is not run there, and the
  // smoke fallback is a Linux spec (never phase-1, which Linux leaves out).
  const linux = select.selectSpecs({ changed, specs, captureBrowserInstalled: true, os: "linux" });
  expect(linux.run.map((r) => r.name)).toEqual(["e2e-artifacts-untracked.spec.ts"]);
  expect(linux.skipped).toEqual([expect.objectContaining({ name: "phase-6.spec.ts", wrongOs: true })]);

  // The iPhone build is never started on Linux, and says so.
  const ios = outside.OUTSIDE_CHECKS.find((c) => c.id === "ios-simulator-build")!;
  const outcome = await outside.runOutsideCheck(ios, { root: ROOT, platform: "linux", available: () => true });
  expect(outcome).toEqual({ skipped: "needs macOS; not run on this Linux machine", wrongOs: true });

  // So the run fails, naming what needs a Mac: it can never pass with the Mac app unproven.
  const failed = select.wrongOsResult(linux, [ios], "linux");
  expect(failed?.status).toBe("failed");
  expect(failed?.titlePath).toEqual(["Needs another OS than Linux"]);
  const message = failed!.attempts[0].error.message;
  expect(message).toContain("this run cannot pass: run the Test column on a macOS machine");
  expect(message).toContain("- phase-6.spec.ts: needs macOS: launches the Electron app");
  expect(message).toContain("- iPhone app builds for the simulator (xcodebuild): needs macOS");

  // On macOS the same change runs its spec, and nothing is added to the report.
  const mac = select.selectSpecs({ changed, specs, captureBrowserInstalled: true, os: "darwin" });
  expect(mac.run.map((r) => r.name)).toEqual(["phase-6.spec.ts"]);
  expect(select.wrongOsResult(mac, [], "darwin")).toBeNull();
});

/*
 * Placement (AFT-628's router) asks the project's `aftermath.runner.osFor` what a card's change
 * needs before it sends the suite to a runner. Run here exactly as the router runs it: the
 * command from Aftermath's root package.json, in Aftermath's checkout, with `--tree <card tree>
 * --base <commit>`, against a card tree holding the real e2e suite.
 */
test("platform-needs-placement-sends-only-linux-capable-changes-to-linux", () => {
  test.setTimeout(120_000);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { aftermath: { runner: { os: string[]; osFor: string[] } } };
  expect(pkg.aftermath.runner.os).toEqual(["darwin"]);
  const [cmd, ...args] = pkg.aftermath.runner.osFor;
  expect(cmd).toBe("node");

  const tree = mkdtempSync(join(tmpdir(), "aft-631-card-"));
  try {
    const git = (...a: string[]) => {
      const r = spawnSync("git", ["-C", tree, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git("init", "-q");
    cpSync(join(ROOT, "e2e"), join(tree, "e2e"), { recursive: true, filter: (src) => !/[/\\](artifacts|test-results|\.browsers|\.packaged|fixtures)([/\\]|$)/.test(src) });
    mkdirSync(join(tree, "apps/desktop/src"), { recursive: true });
    writeFileSync(join(tree, "apps/desktop/src/main.ts"), "export const boot = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const needs = () => {
      const r = spawnSync(process.execPath, [...args, "--tree", tree, "--base", base], { cwd: ROOT, encoding: "utf8", timeout: 90_000 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { os: string[]; why: string[] };
    };

    // Only a Linux-capable spec changed: a Linux runner may take it.
    writeFileSync(join(tree, "e2e/own-server-cli.spec.ts"), `${readFileSync(join(tree, "e2e/own-server-cli.spec.ts"), "utf8")}\n// touched\n`);
    expect(needs().os).toEqual(["darwin", "linux"]);

    // Electron main-process code that maps to no spec: the Mac smokes it with the app, so the Mac's.
    git("checkout", "-q", "--", ".");
    // A name no spec holds (built here, so not even this spec's own text names it).
    const fresh = ["zz", "Unnamed", String(Date.now())].join("");
    writeFileSync(join(tree, "apps/desktop/src/main.ts"), `export const boot = 1;\nexport const ${fresh} = 1;\n`);
    const app = needs();
    expect(app.os).toEqual(["darwin"]);
    expect(app.why.join("\n")).toContain("phase-1.spec.ts (the smoke set: nothing else maps): needs macOS: launches the Electron app");

    // An iPhone app change: Xcode's checks are never placed on Linux.
    git("checkout", "-q", "--", ".");
    mkdirSync(join(tree, "apps/ios/Aftermath"), { recursive: true });
    writeFileSync(join(tree, "apps/ios/Aftermath/App.swift"), "// app\n");
    const ios = needs();
    expect(ios.os).toEqual(["darwin"]);
    expect(ios.why.join("\n")).toContain("iPhone app builds for the simulator (xcodebuild): needs macOS");
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
