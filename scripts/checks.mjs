#!/usr/bin/env node
// Aftermath's own checks and the OSes each one proves something on (AFT-631).
//
// Runner machines (AFT-627) may be Macs or Linux boxes. Each check here says whether it needs
// macOS (the Electron app, Mac packaging and notarization, Xcode and Swift) or runs on Linux too
// (tsc, lint, the server/contracts/agent unit tests, the scripts' own tests), so a Linux runner
// takes the second set and Macs keep what only they can do. A Linux run of a Mac-only check proves
// nothing about the Mac app: it is never run there, and `--os linux` lists it as left to a Mac.
//
// The e2e suite declares its own platform needs per spec in `e2e/helpers/platforms.mjs` (on Linux
// only the specs listed there as Linux-capable run); the board's outside checks (the iPhone build,
// AftermathKit's swift test, the cloud host smoke, actionlint) carry theirs in
// `scripts/board-e2e/outside-checks.mjs` (`os`).
//
//   node scripts/checks.mjs --list [--os darwin|linux]   what runs on that OS (default: this one)
//   node scripts/checks.mjs [--os linux] [--only id,…]   runs them, one after the other
//
// Unit tests that exercise a Mac mechanism for real (the seatbelt under `sandbox-exec`, the
// Keychain, keep-awake) skip themselves where that mechanism is missing, and the Linux bubblewrap
// sandbox tests run only where `bwrap` works: the one `unit-tests` check runs everywhere and
// proves each OS's own half.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LINUX, LINUX_SPECS, MAC, OS_NAMES, RUNNER_OSES } from "../e2e/helpers/platforms.mjs";
import { OUTSIDE_CHECKS } from "./board-e2e/outside-checks.mjs";

const ANY = [MAC, LINUX];
const MAC_ONLY = [MAC];

/**
 * The checks, in the order they run. `os`: the OSes it proves something on. `why`: what it needs,
 * or why Linux proves the same. `command`: program and arguments, run at the repo root.
 */
export const CHECKS = [
  { id: "typecheck", title: "TypeScript (tsc, every package)", os: ANY, why: "the compiler is the same everywhere", command: ["vp", ["run", "-r", "typecheck"]] },
  { id: "lint", title: "Lint (vp lint)", os: ANY, why: "the linter is the same everywhere", command: ["vp", ["lint"]] },
  {
    id: "unit-tests",
    title: "Unit tests (server, contracts, agents, web, desktop)",
    os: ANY,
    why: "Mac-mechanism tests (seatbelt, Keychain, keep-awake) skip themselves off macOS; the bubblewrap tests run only on Linux",
    command: ["vp", ["test", "run"]],
  },
  {
    id: "script-tests",
    title: "The scripts' own tests (board e2e harness, e2e helpers, externals, Vite config, each system's words)",
    os: ANY,
    why: "Node only",
    command: ["node", ["--test", "scripts/board-e2e/", "e2e/helpers/", "scripts/check-externals.test.mjs", "scripts/vite-config.test.mjs", "scripts/checks.test.mjs", "scripts/os-words.test.mjs"]],
  },
  {
    id: "signing-tests",
    title: "Mac signing, release and app identity tests",
    os: MAC_ONLY,
    why: "Mac packaging and notarization (release-mac.mjs runs on macOS arm64 only)",
    command: ["node", ["--test", "scripts/signing.test.mjs", "scripts/release-mac.test.mjs", "scripts/app-identity.test.mjs"]],
  },
  {
    id: "device-helper-build",
    title: "Device helper and computer-use bundle (swift build)",
    os: MAC_ONLY,
    why: "Swift and Xcode",
    command: ["sh", ["-c", "swift build -c release --arch arm64 --package-path apps/device-helper"]],
  },
  {
    id: "package",
    title: "The Mac app's package (scripts/package.mjs)",
    os: MAC_ONLY,
    why: "packaging targets macOS arm64 only",
    command: ["node", ["scripts/package.mjs"]],
  },
];

/** Whether `check` runs on `os`. */
export const checkRunsOn = (check, os) => check.os.includes(os);

/**
 * Every check and outside check, split by whether it runs on `os`: `run` (this OS proves it) and
 * `elsewhere` (left to a machine of another OS, with what it needs). Pure.
 */
export function checksFor(os, { checks = CHECKS, outside = OUTSIDE_CHECKS } = {}) {
  const all = [
    ...checks.map((c) => ({ id: c.id, title: c.title, os: c.os, why: c.why, kind: "check" })),
    ...outside.map((c) => ({ id: c.id, title: c.title, os: c.os, why: `outside check (needs ${c.needs})`, kind: "outside-check" })),
  ];
  return { run: all.filter((c) => c.os.includes(os)), elsewhere: all.filter((c) => !c.os.includes(os)) };
}

const osWords = (oses) => oses.map((o) => OS_NAMES[o] ?? o).join(" or ");

function parseArgs(argv) {
  const opts = { os: process.platform, list: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") opts.list = true;
    else if (a === "--os") opts.os = argv[++i];
    else if (a === "--only") opts.only = String(argv[++i] ?? "").split(",").filter(Boolean);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!RUNNER_OSES.includes(opts.os)) throw new Error(`--os must be one of ${RUNNER_OSES.join(", ")}, got "${opts.os}"`);
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { run, elsewhere } = checksFor(opts.os);
  if (opts.list) {
    console.log(`On ${OS_NAMES[opts.os]}:`);
    for (const c of run) console.log(`  ${c.id}  ${c.title}  (${c.why})`);
    console.log(`Left to ${opts.os === MAC ? "another machine" : "a Mac"}:`);
    for (const c of elsewhere) console.log(`  ${c.id}  ${c.title}  needs ${osWords(c.os)}: ${c.why}`);
    console.log(`e2e specs: declared per spec in e2e/helpers/platforms.mjs (${Object.keys(LINUX_SPECS).length} run on Linux too; the rest are macOS only)`);
    return 0;
  }
  if (opts.os !== process.platform) {
    console.error(`--os ${opts.os} on a ${OS_NAMES[process.platform] ?? process.platform} machine: use --list to see that OS's set`);
    return 1;
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const toRun = CHECKS.filter((c) => checkRunsOn(c, opts.os) && (opts.only === null || opts.only.includes(c.id)));
  const failed = [];
  for (const c of toRun) {
    const [cmd, args] = c.command;
    console.log(`\n== ${c.id}: ${cmd} ${args.join(" ")}`);
    const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
    if (r.status !== 0) failed.push(c.id);
  }
  for (const c of CHECKS.filter((c) => !checkRunsOn(c, opts.os))) console.log(`not run here: ${c.id} needs ${osWords(c.os)} (${c.why})`);
  console.log(failed.length === 0 ? `\nall ${toRun.length} checks passed on ${OS_NAMES[opts.os]}` : `\nfailed: ${failed.join(", ")}`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
