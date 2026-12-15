#!/usr/bin/env node
// A distributable macOS release of Aftermath (owner 2026-12-15): build, package and sign (through
// scripts/package.mjs, with the identity scripts/signing.mjs picks), notarize, staple, a DMG and a zip
// of the app, and their SHA-256.
//
// Usage: node scripts/release-mac.mjs [--skip-build] [--dry-run]    (pnpm release:mac)
//
//   AFTERMATH_MAC_SIGN_IDENTITY  the Developer ID Application identity (name, part of it or SHA-1)
//   APPLE_TEAM_ID                its team: the identity and the signed app must be that team's
//   AFTERMATH_NOTARIZE=1         notarize and staple the app and the DMG
//   AFTERMATH_NOTARY_PROFILE     the `xcrun notarytool store-credentials` profile (default aftermath-notary)
//   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER
//                                or an App Store Connect API key (the .p8 file's path, its id, its
//                                issuer) instead of the profile, for CI runners
//
// --dry-run resolves the options and prints every step it would run, running none of them.
//
// Separate from the owner's manual update (/tmp/upd-build.sh), which runs `package` alone: this
// script only adds steps after it, in apps/desktop/release. The app's release update installs the
// zip and .sha256 this script makes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { macSigningFromEnv } from "../apps/desktop/electron-builder.config.mjs";
import { codesignArg, isDeveloperId, resolveSigningIdentity } from "./signing.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_DIR = "apps/desktop/release";
const APP_PATH = `${RELEASE_DIR}/mac-arm64/Aftermath.app`;
const VOLUME_NAME = "Aftermath";
/** How many of notarytool's issues to print when Apple refuses an upload. */
const MAX_LOG_ISSUES = 25;

class ReleaseError extends Error {}
const log = (line) => console.log(`[release] ${line}`);
const fail = (message) => {
  throw new ReleaseError(message);
};

/** The files a release writes, below apps/desktop/release (git-ignored; `package` empties it first). */
export const releasePaths = (version) => ({
  app: APP_PATH,
  /** The app as uploaded to Apple (before its ticket is stapled). */
  notaryZip: `${RELEASE_DIR}/Aftermath-${version}-arm64-notarize.zip`,
  /** The app as shipped: zipped after stapling, so it carries its ticket. */
  zip: `${RELEASE_DIR}/Aftermath-${version}-arm64.zip`,
  dmgRoot: `${RELEASE_DIR}/dmg-root`,
  dmg: `${RELEASE_DIR}/Aftermath-${version}-arm64.dmg`,
});

/**
 * Every step of a release, in order (pure: the executor and --dry-run share it). A step is
 * `{ label, run: [cmd, ...args] }`, or a step the executor does itself: `notarize` (submit, wait,
 * the log on failure), `dmgRoot` (the app and an /Applications link), `sha256`.
 *
 * `signing` is scripts/signing.mjs's choice; `notarize` is `macSigningFromEnv`'s (undefined: off).
 * Notarizing needs a Developer ID (throws otherwise). spctl is asked only of a notarized release:
 * Gatekeeper refuses an ad hoc, local or unnotarized signature by design.
 */
export const releasePlan = ({ signing, notarize, version, skipBuild = false }) => {
  if (notarize !== undefined && !isDeveloperId(signing)) {
    fail(`AFTERMATH_NOTARIZE=1 needs a "Developer ID Application" identity; the build would be signed ${signing.kind === "adhoc" ? "ad hoc" : `by "${signing.name}"`}`);
  }
  const paths = releasePaths(version);
  const steps = [];
  if (notarize !== undefined) {
    // Before the long build: the credentials exist and Apple accepts them.
    steps.push({ label: "notary credentials", run: ["xcrun", "notarytool", "history", ...notaryAuthArgs(notarize), "--output-format", "json"] });
  }
  steps.push({ label: "package (build, sign)", run: [process.execPath, "scripts/package.mjs", ...(skipBuild ? ["--skip-build"] : [])] });
  steps.push({ label: "verify app signature", run: ["codesign", "--verify", "--deep", "--strict", "--verbose=2", paths.app] });
  if (notarize !== undefined) {
    steps.push({ label: "zip app for notarization", run: ["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", paths.app, paths.notaryZip] });
    steps.push({ label: "notarize app", notarize: paths.notaryZip, credentials: notarize });
    steps.push({ label: "staple app", run: ["xcrun", "stapler", "staple", paths.app] });
    steps.push({ label: "validate app ticket", run: ["xcrun", "stapler", "validate", paths.app] });
    steps.push({ label: "gatekeeper app", run: ["spctl", "-a", "-vvv", "-t", "exec", paths.app] });
  }
  steps.push({ label: "zip app", run: ["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", paths.app, paths.zip] });
  steps.push({ label: "dmg contents", dmgRoot: paths.dmgRoot, app: paths.app });
  steps.push({ label: "dmg", run: ["hdiutil", "create", "-volname", VOLUME_NAME, "-srcfolder", paths.dmgRoot, "-ov", "-format", "UDZO", paths.dmg] });
  if (signing.kind === "identity") {
    steps.push({ label: "sign dmg", run: ["codesign", "--force", "--sign", codesignArg(signing), isDeveloperId(signing) ? "--timestamp" : "--timestamp=none", paths.dmg] });
    steps.push({ label: "verify dmg signature", run: ["codesign", "--verify", "--strict", "--verbose=2", paths.dmg] });
  }
  if (notarize !== undefined) {
    steps.push({ label: "notarize dmg", notarize: paths.dmg, credentials: notarize });
    steps.push({ label: "staple dmg", run: ["xcrun", "stapler", "staple", paths.dmg] });
    steps.push({ label: "validate dmg ticket", run: ["xcrun", "stapler", "validate", paths.dmg] });
    steps.push({ label: "gatekeeper dmg", run: ["spctl", "-a", "-vvv", "-t", "open", "--context", "context:primary-signature", paths.dmg] });
  }
  steps.push({ label: "sha256", sha256: paths.dmg });
  steps.push({ label: "sha256 zip", sha256: paths.zip });
  return steps;
};

/**
 * notarytool's credential options: the keychain profile, or the API key (the .p8 file's path, its
 * id and issuer: no key material on the command line).
 */
export const notaryAuthArgs = (notarize) =>
  notarize.apiKey !== undefined
    ? ["--key", notarize.apiKey.key, "--key-id", notarize.apiKey.keyId, "--issuer", notarize.apiKey.issuer]
    : ["--keychain-profile", notarize.profile];

const describeNotary = (notarize) => (notarize.apiKey !== undefined ? `API key ${notarize.apiKey.keyId}` : `profile ${notarize.profile}`);

/** One line per step, as --dry-run prints it. */
export const describeStep = (step) => {
  if (step.run !== undefined) return `${step.label}: ${step.run.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;
  if (step.notarize !== undefined) return `${step.label}: xcrun notarytool submit ${step.notarize} ${notaryAuthArgs(step.credentials).join(" ")} --wait (on failure: notarytool log)`;
  if (step.dmgRoot !== undefined) return `${step.label}: ${step.dmgRoot}/ = ditto ${step.app} + Applications -> /Applications`;
  return `${step.label}: shasum -a 256 ${step.sha256} (and ${step.sha256}.sha256)`;
};

/**
 * notarytool's log (`xcrun notarytool log <id>`, JSON) as a few readable lines: the status, its
 * summary and the issues (severity, path, message). Text that is not that JSON is returned as is.
 */
export const summarizeNotaryLog = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.trim();
  }
  const lines = [`status: ${parsed.status ?? "?"}${parsed.statusSummary ? ` (${parsed.statusSummary})` : ""}`];
  const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
  for (const issue of issues.slice(0, MAX_LOG_ISSUES)) {
    lines.push(`${issue.severity ?? "issue"}: ${issue.path ?? "?"}${issue.architecture ? ` [${issue.architecture}]` : ""}: ${issue.message ?? ""}`.trimEnd());
  }
  if (issues.length > MAX_LOG_ISSUES) lines.push(`… and ${issues.length - MAX_LOG_ISSUES} more issues`);
  return lines.join("\n");
};

const abs = (path) => resolve(ROOT, path);
const absArgs = (args) => args.map((a) => (a.startsWith(`${RELEASE_DIR}/`) ? abs(a) : a));

const runStep = (step) => {
  const [cmd, ...args] = absArgs(step.run);
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (result.error) fail(`${step.label}: ${result.error.message}`);
  if (result.status !== 0) fail(`${step.label}: ${cmd} exited ${result.status ?? result.signal}`);
};

const notarizeStep = ({ label, notarize: file, credentials }) => {
  log(`${label}: uploading ${basename(file)} (this waits for Apple, usually a few minutes)`);
  const auth = notaryAuthArgs(credentials);
  const submit = spawnSync("xcrun", ["notarytool", "submit", abs(file), ...auth, "--wait", "--output-format", "json"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (submit.error) fail(`${label}: ${submit.error.message}`);
  let result;
  try {
    result = JSON.parse(submit.stdout);
  } catch {
    result = undefined;
  }
  if (submit.status === 0 && result?.status === "Accepted") {
    log(`${label}: accepted (submission ${result.id})`);
    return;
  }
  if (result?.id !== undefined) {
    const notaryLog = spawnSync("xcrun", ["notarytool", "log", result.id, ...auth], { cwd: ROOT, encoding: "utf8" });
    console.error(`[release] notarytool log ${result.id}:\n${summarizeNotaryLog(`${notaryLog.stdout}${notaryLog.stderr}`)}`);
  }
  fail(`${label}: notarization ${result?.status ?? "failed"}${result?.message ? ` (${result.message})` : ""}${result === undefined ? `: ${submit.stdout.trim()}` : ""}`);
};

const dmgRootStep = ({ dmgRoot, app }) => {
  const dir = abs(dmgRoot);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // ditto keeps the signature, extended attributes and the stapled ticket.
  runStep({ label: "copy app into the dmg", run: ["ditto", abs(app), join(dir, basename(app))] });
  symlinkSync("/Applications", join(dir, "Applications"));
};

/** The file's SHA-256 (hex), streamed. */
export const sha256File = (file) =>
  new Promise((done, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => done(hash.digest("hex")));
  });

const main = async () => {
  const dryRun = process.argv.includes("--dry-run");
  const skipBuild = process.argv.includes("--skip-build");
  if (process.platform !== "darwin" || process.arch !== "arm64") fail("a macOS release is built on macOS arm64");
  const { version } = JSON.parse(readFileSync(abs("apps/desktop/package.json"), "utf8"));
  const { notarize, teamId } = macSigningFromEnv(process.env);
  const signing = resolveSigningIdentity(process.env);
  const steps = releasePlan({ signing, notarize, version, skipBuild });

  log(`Aftermath ${version}; signing ${signing.kind === "adhoc" ? "ad hoc" : `"${signing.name}" (${signing.source})`}${teamId === undefined ? "" : `, team ${teamId}`}; notarization ${notarize === undefined ? "off" : `on (${describeNotary(notarize)})`}`);
  if (notarize?.apiKey !== undefined && !dryRun && !existsSync(notarize.apiKey.key)) fail(`APPLE_API_KEY=${notarize.apiKey.key}: no such file (the .p8 key's path)`);
  if (!isDeveloperId(signing)) log("WARN not a Developer ID signature: Gatekeeper will warn on other Macs (fine for a dry run or a local build)");
  else if (notarize === undefined) log("WARN not notarized (AFTERMATH_NOTARIZE=1 notarizes): Gatekeeper will warn on other Macs");

  if (dryRun) {
    for (const [i, step] of steps.entries()) log(`dry run ${i + 1}/${steps.length} ${describeStep(step)}`);
    log("dry run: nothing was run");
    return;
  }

  for (const [i, step] of steps.entries()) {
    log(`${i + 1}/${steps.length} ${step.label}`);
    if (step.run !== undefined) runStep(step);
    else if (step.notarize !== undefined) notarizeStep(step);
    else if (step.dmgRoot !== undefined) dmgRootStep(step);
    else {
      const file = abs(step.sha256);
      if (!existsSync(file)) fail(`${step.sha256} was not produced`);
      const digest = await sha256File(file);
      writeFileSync(`${file}.sha256`, `${digest}  ${basename(file)}\n`);
      log(`SHA-256 ${digest}  ${relative(ROOT, file)}`);
    }
  }
  rmSync(abs(releasePaths(version).dmgRoot), { recursive: true, force: true });
  log(`done: ${releasePaths(version).dmg}`);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    // The script's own failures and the env's (signing.mjs, the builder config) read as one line.
    console.error(`[release] FAIL ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
