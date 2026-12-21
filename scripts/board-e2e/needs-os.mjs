#!/usr/bin/env node
// Which OSes a card's Test run needs (AFT-631): what the board's placement (AFT-628's router,
// `aftermath.runner.osFor` in the root package.json) asks before it sends a suite to a runner.
//
//   node scripts/board-e2e/needs-os.mjs --tree <card worktree> --base <commit>
//   → {"os":["darwin","linux"],"why":[…]}   only Linux-capable work: a Linux runner may take it
//   → {"os":["darwin"],"why":[…]}           some work needs a Mac: only a Mac may take it
//
// It runs the same selection as the Test run (`selectSpecs`, as a Linux machine would), plus the
// outside checks and the packaging check the change calls for, and asks of each what OS it needs
// (`e2e/helpers/platforms.mjs`, each check's `os`). The board runs this file from the project's own
// checkout, never the card's: the card's tree is only read (its diff, its files), never executed.
// Anything it cannot decide (no tree, no base, an error) is the Mac's: the router then falls back
// to the project's fixed `aftermath.runner.os`.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LINUX, MAC, platformSkipReason } from "../../e2e/helpers/platforms.mjs";
import { OUTSIDE_CHECKS, outsideChecksFor } from "./outside-checks.mjs";
import { packagingTriggers } from "./packaging.mjs";
import { isRelevantPath, isUiComponentPath, selectSpecs } from "./select.mjs";

/**
 * The OSes a change's Test run needs, from what it selects. Pure: the caller reads the tree.
 * `os`: `[darwin, linux]` when every selected spec and check runs on Linux too, else `[darwin]`.
 */
export function runnerOsFor({ changed, specs, iosSpecs = [], helpers = [], sources = [], outside = OUTSIDE_CHECKS }) {
  const paths = changed.map((c) => c.path);
  const input = { changed, specs, iosSpecs, helpers, sources, captureBrowserInstalled: true };
  const selection = selectSpecs({ ...input, os: LINUX });
  const why = [];
  for (const s of selection.skipped) if (s.wrongOs === true) why.push(`${s.name}: ${s.reason}`);
  // Review: what a Mac would run for the same change. Linux may swap in other specs (the smoke set:
  // phase-1 launches the app, so Linux smokes with a git check), never reported as a wrong-OS skip;
  // any spec the Mac run holds that Linux cannot run makes it the Mac's.
  const mac = selectSpecs({ ...input, os: MAC });
  for (const r of mac.run) {
    const reason = platformSkipReason(r.name, LINUX);
    if (reason !== null && !why.some((w) => w.startsWith(`${r.name}:`))) why.push(`${r.name}${mac.smoke ? " (the smoke set: nothing else maps)" : ""}: ${reason}`);
  }
  for (const { check } of outsideChecksFor(paths, outside)) if (!check.os.includes(LINUX)) why.push(`${check.title}: needs macOS`);
  const packaging = packagingTriggers(paths);
  if (packaging.length > 0) why.push(`the packaging externals check (Mac packaging; ${packaging.join(", ")})`);
  return why.length === 0
    ? { os: [MAC, LINUX], why: [`${selection.run.length} spec(s) selected, all Linux-capable; no Mac-only check`] }
    : { os: [MAC], why };
}

// ---------------------------------------------------------------- reading a card's tree

const git = (tree, args) => execFileSync("git", args, { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });

const fileIn = (tree, path) => {
  const abs = join(tree, path);
  return statSync(abs, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(abs, "utf8") : null;
};

const specsIn = (dir, prefix = "") =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".spec.ts"))
        .sort()
        .map((f) => ({ name: `${prefix}${f}`, source: readFileSync(join(dir, f), "utf8") }))
    : [];

/** What `runnerOsFor` takes, read from a card's tree against `base` (its diff and files; nothing run). */
export function readTree(tree, base) {
  const tracked = git(tree, ["diff", "--name-only", base]).split("\n");
  const untracked = git(tree, ["ls-files", "--others", "--exclude-standard"]).split("\n");
  const paths = [...new Set([...tracked, ...untracked].map((p) => p.trim()).filter((p) => p !== ""))];
  const changed = paths.map((path) =>
    isRelevantPath(path) ? { path, source: fileIn(tree, path), patch: git(tree, ["diff", "-U0", base, "--", path]) || null } : { path, source: null, patch: null },
  );
  const e2e = join(tree, "e2e");
  const helpersDir = join(e2e, "helpers");
  const helpers = existsSync(helpersDir)
    ? readdirSync(helpersDir)
        .filter((f) => /\.(ts|mts|mjs|js|cjs)$/.test(f) && !f.endsWith(".d.mts"))
        .sort()
        .map((name) => ({ name, source: readFileSync(join(helpersDir, name), "utf8") }))
    : [];
  const sources = [];
  if (changed.some((c) => isUiComponentPath(c.path))) {
    const walk = (rel) => {
      for (const e of readdirSync(join(tree, rel), { withFileTypes: true })) {
        const path = `${rel}/${e.name}`;
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && e.name !== "dist") walk(path);
        } else if (/\.(tsx?|mts)$/.test(e.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name)) sources.push({ path, source: readFileSync(join(tree, path), "utf8") });
      }
    };
    if (existsSync(join(tree, "apps/web/src"))) walk("apps/web/src");
  }
  return { changed, specs: specsIn(e2e), iosSpecs: specsIn(join(e2e, "ios"), "ios/"), helpers, sources };
}

function main(argv) {
  let tree = null;
  let base = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tree") tree = argv[++i] ?? null;
    else if (argv[i] === "--base") base = argv[++i] ?? null;
  }
  if (tree === null || base === null || !/^[0-9a-f]{7,64}$/i.test(base)) {
    console.log(JSON.stringify({ os: [MAC], why: ["no card tree or base commit: the Mac's"] }));
    return 0;
  }
  console.log(JSON.stringify(runnerOsFor(readTree(resolve(tree), base))));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.log(JSON.stringify({ os: [MAC], why: [`could not read the change: ${e instanceof Error ? e.message : String(e)}`] }));
  }
}
