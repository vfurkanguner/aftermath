// node --test scripts/release-mac.test.mjs
// Release signing (2026-12-15): the builder config's env handling, the release plan, and a dry run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import builtDefault, { builderConfig, DEFAULT_NOTARY_PROFILE, macSigningFromEnv } from "../apps/desktop/electron-builder.config.mjs";
import { describeStep, notaryAuthArgs, releasePaths, releasePlan, summarizeNotaryLog } from "./release-mac.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "Developer ID Application: Example Co (TEAM123456)";
const DEV_ID = { kind: "identity", source: "env", hash: "D".repeat(40), name: NAME, builderIdentity: "Example Co (TEAM123456)", timestamp: undefined };
const LOCAL = { kind: "identity", source: "local", hash: "B".repeat(40), name: "Aftermath Local Signing", builderIdentity: "Aftermath Local Signing", timestamp: "none" };
const ADHOC = { kind: "adhoc", source: "env" };

test("env unset: the config signs exactly as before (ad hoc `-`, hardened runtime, no notarization)", () => {
  const { mac } = builderConfig({});
  assert.equal(mac.identity, "-");
  assert.equal(mac.hardenedRuntime, true);
  assert.equal(mac.notarize, false);
  assert.equal(mac.timestamp, undefined);
  assert.equal(mac.entitlements, mac.entitlementsInherit);
  assert.deepEqual(macSigningFromEnv({}), { requested: undefined, adhoc: false, identity: "-", teamId: undefined, notarize: undefined });
  // Blank is unset; the default export is the config of this process's env.
  assert.equal(builderConfig({ AFTERMATH_MAC_SIGN_IDENTITY: "  ", AFTERMATH_NOTARIZE: "" }).mac.identity, "-");
  assert.deepEqual(Object.keys(builtDefault).sort(), Object.keys(builderConfig({})).sort());
});

test("env set: the identity (without electron-builder's own prefix), the team and the notary profile", () => {
  const env = { AFTERMATH_MAC_SIGN_IDENTITY: NAME, APPLE_TEAM_ID: "TEAM123456", AFTERMATH_NOTARIZE: "1" };
  assert.equal(builderConfig(env).mac.identity, "Example Co (TEAM123456)");
  // electron-builder never notarizes: release-mac.mjs does, with the keychain profile.
  assert.equal(builderConfig(env).mac.notarize, false);
  assert.deepEqual(macSigningFromEnv(env), { requested: NAME, adhoc: false, identity: "Example Co (TEAM123456)", teamId: "TEAM123456", notarize: { profile: DEFAULT_NOTARY_PROFILE } });
  assert.deepEqual(macSigningFromEnv({ ...env, AFTERMATH_NOTARY_PROFILE: "other" }).notarize, { profile: "other" });
  assert.equal(macSigningFromEnv({ ...env, AFTERMATH_NOTARIZE: "0" }).notarize, undefined);
  // The older variable still works; the new one wins.
  assert.equal(macSigningFromEnv({ AFTERMATH_SIGN_IDENTITY: "Aftermath Local Signing" }).identity, "Aftermath Local Signing");
  assert.equal(macSigningFromEnv({ AFTERMATH_SIGN_IDENTITY: "x", AFTERMATH_MAC_SIGN_IDENTITY: "adhoc" }).identity, "-");
});

test("env contradictions fail instead of signing something else", () => {
  assert.throws(() => macSigningFromEnv({ APPLE_TEAM_ID: "team" }), /10 upper-case letters and digits/);
  assert.throws(() => macSigningFromEnv({ APPLE_TEAM_ID: "TEAM123456", AFTERMATH_MAC_SIGN_IDENTITY: "-" }), /no team/);
  assert.throws(() => macSigningFromEnv({ AFTERMATH_NOTARIZE: "yes" }), /use 1 to notarize/);
  assert.throws(() => macSigningFromEnv({ AFTERMATH_NOTARIZE: "1", AFTERMATH_MAC_SIGN_IDENTITY: "-" }), /needs a Developer ID/);
});

const labels = (steps) => steps.map((s) => s.label);

test("signing off: package, verify, dmg and its SHA-256; no notarization, no spctl", () => {
  const steps = releasePlan({ signing: ADHOC, notarize: undefined, version: "1.2.3" });
  assert.deepEqual(labels(steps), ["package (build, sign)", "verify app signature", "zip app", "dmg contents", "dmg", "sha256", "sha256 zip"]);
  assert.equal(steps.at(-2).sha256, "apps/desktop/release/Aftermath-1.2.3-arm64.dmg");
  assert.equal(steps.at(-1).sha256, "apps/desktop/release/Aftermath-1.2.3-arm64.zip");
  assert.deepEqual(releasePlan({ signing: ADHOC, notarize: undefined, version: "1", skipBuild: true })[0].run.slice(1), ["scripts/package.mjs", "--skip-build"]);
  // A local certificate signs the dmg too, without Apple's time stamp.
  const local = releasePlan({ signing: LOCAL, notarize: undefined, version: "1" });
  assert.ok(local.find((s) => s.label === "sign dmg").run.includes("--timestamp=none"));
  assert.throws(() => releasePlan({ signing: LOCAL, notarize: { profile: "p" }, version: "1" }), /needs a "Developer ID Application" identity/);
  assert.throws(() => releasePlan({ signing: ADHOC, notarize: { profile: "p" }, version: "1" }), /signed ad hoc/);
});

test("Developer ID + notarization: the app is notarized and stapled before the dmg, then the dmg", () => {
  const steps = releasePlan({ signing: DEV_ID, notarize: { profile: "aftermath-notary" }, version: "1.2.3" });
  assert.deepEqual(labels(steps), [
    "notary credentials",
    "package (build, sign)",
    "verify app signature",
    "zip app for notarization",
    "notarize app",
    "staple app",
    "validate app ticket",
    "gatekeeper app",
    "zip app",
    "dmg contents",
    "dmg",
    "sign dmg",
    "verify dmg signature",
    "notarize dmg",
    "staple dmg",
    "validate dmg ticket",
    "gatekeeper dmg",
    "sha256",
    "sha256 zip",
  ]);
  const paths = releasePaths("1.2.3");
  assert.deepEqual(steps.find((s) => s.label === "notarize app"), { label: "notarize app", notarize: paths.notaryZip, credentials: { profile: "aftermath-notary" } });
  assert.deepEqual(steps.find((s) => s.label === "gatekeeper app").run, ["spctl", "-a", "-vvv", "-t", "exec", paths.app]);
  // The shipped zip is made after stapling, apart from the one uploaded to Apple.
  assert.deepEqual(steps.find((s) => s.label === "zip app").run.slice(-2), [paths.app, paths.zip]);
  assert.notEqual(paths.notaryZip, paths.zip);
  assert.deepEqual(steps.find((s) => s.label === "sign dmg").run, ["codesign", "--force", "--sign", DEV_ID.hash, "--timestamp", paths.dmg]);
  // No secret in any command: only the profile's name.
  for (const step of steps) assert.doesNotMatch(describeStep(step), /password|--key |--apple-id/);
  assert.match(describeStep(steps.find((s) => s.label === "notarize dmg")), /notarytool submit .*--keychain-profile aftermath-notary --wait/);
});

const API_ENV = { APPLE_API_KEY: "/tmp/runner/AuthKey.p8", APPLE_API_KEY_ID: "KEYID12345", APPLE_API_ISSUER: "00000000-1111-2222-3333-444444444444" };
const API_KEY = { apiKey: { key: API_ENV.APPLE_API_KEY, keyId: API_ENV.APPLE_API_KEY_ID, issuer: API_ENV.APPLE_API_ISSUER } };

test("API key notarization (CI): the env's key path, id and issuer replace the keychain profile", () => {
  const env = { AFTERMATH_MAC_SIGN_IDENTITY: NAME, APPLE_TEAM_ID: "TEAM123456", AFTERMATH_NOTARIZE: "1", ...API_ENV };
  assert.deepEqual(macSigningFromEnv(env).notarize, API_KEY);
  assert.equal(builderConfig(env).mac.notarize, false);
  // Without AFTERMATH_NOTARIZE=1 the key is ignored, as the profile is.
  assert.equal(macSigningFromEnv({ ...env, AFTERMATH_NOTARIZE: "0" }).notarize, undefined);
  // Half a key, or a key and a profile, is a mistake, never a silent fallback to the profile.
  assert.throws(() => macSigningFromEnv({ ...env, APPLE_API_ISSUER: "" }), /APPLE_API_ISSUER is unset/);
  assert.throws(() => macSigningFromEnv({ AFTERMATH_NOTARIZE: "1", APPLE_API_KEY_ID: "KEYID12345" }), /APPLE_API_KEY, APPLE_API_ISSUER are unset/);
  assert.throws(() => macSigningFromEnv({ ...env, AFTERMATH_NOTARY_PROFILE: "aftermath-notary" }), /both set/);

  assert.deepEqual(notaryAuthArgs(API_KEY), ["--key", API_ENV.APPLE_API_KEY, "--key-id", "KEYID12345", "--issuer", API_ENV.APPLE_API_ISSUER]);
  assert.deepEqual(notaryAuthArgs({ profile: "p" }), ["--keychain-profile", "p"]);

  const steps = releasePlan({ signing: DEV_ID, notarize: API_KEY, version: "1.2.3" });
  const profileSteps = releasePlan({ signing: DEV_ID, notarize: { profile: "aftermath-notary" }, version: "1.2.3" });
  assert.deepEqual(labels(steps), labels(profileSteps));
  assert.deepEqual(steps[0].run, ["xcrun", "notarytool", "history", ...notaryAuthArgs(API_KEY), "--output-format", "json"]);
  for (const label of ["notarize app", "notarize dmg"]) assert.deepEqual(steps.find((s) => s.label === label).credentials, API_KEY);
  for (const step of steps) assert.doesNotMatch(describeStep(step), /keychain-profile|password|--apple-id/);
  assert.match(describeStep(steps.find((s) => s.label === "notarize app")), /notarytool submit \S+-notarize\.zip --key \/tmp\/runner\/AuthKey\.p8 --key-id KEYID12345 --issuer \S+ --wait/);
});

test("notarytool's log reads as its status and issues", () => {
  const log = JSON.stringify({
    status: "Invalid",
    statusSummary: "Archive contains critical validation errors",
    issues: [{ severity: "error", path: "Aftermath.zip/Aftermath.app/Contents/Resources/aftermath-device-helper", message: "The signature does not include a secure timestamp.", architecture: "arm64" }],
  });
  assert.equal(
    summarizeNotaryLog(log),
    "status: Invalid (Archive contains critical validation errors)\nerror: Aftermath.zip/Aftermath.app/Contents/Resources/aftermath-device-helper [arm64]: The signature does not include a secure timestamp.",
  );
  assert.equal(summarizeNotaryLog("Error: HTTP status code: 401\n"), "Error: HTTP status code: 401");
  const many = JSON.stringify({ status: "Invalid", issues: Array.from({ length: 30 }, (_, i) => ({ severity: "error", path: `p${i}`, message: "m" })) });
  assert.match(summarizeNotaryLog(many), /… and 5 more issues$/);
});

test("dry run with signing off prints the plan and runs nothing", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, () => {
  const before = existsSync(join(ROOT, "apps/desktop/release"));
  const result = spawnSync(process.execPath, ["scripts/release-mac.mjs", "--dry-run", "--skip-build"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", AFTERMATH_MAC_SIGN_IDENTITY: "-" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /signing ad hoc; notarization off/);
  assert.match(result.stdout, /dry run 1\/7 package \(build, sign\): .* scripts\/package\.mjs --skip-build/);
  assert.match(result.stdout, /dry run 6\/7 sha256: shasum -a 256 apps\/desktop\/release\/Aftermath-.*-arm64\.dmg/);
  assert.match(result.stdout, /dry run 7\/7 sha256 zip: shasum -a 256 apps\/desktop\/release\/Aftermath-.*-arm64\.zip/);
  assert.match(result.stdout, /dry run: nothing was run/);
  assert.equal(existsSync(join(ROOT, "apps/desktop/release")), before);
});

test("dry run with the signing env unset: today's identity (keychain or ad hoc), no notarization, runs nothing", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, () => {
  const before = existsSync(join(ROOT, "apps/desktop/release"));
  // No AFTERMATH_*/APPLE_* variable at all: the board's and the manual update's environment.
  const result = spawnSync(process.execPath, ["scripts/release-mac.mjs", "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /signing (ad hoc|"[^"]+" \((developer-id|local)\)); notarization off/);
  assert.doesNotMatch(result.stdout, /notarytool|stapler|spctl/);
  assert.match(result.stdout, /package \(build, sign\): .* scripts\/package\.mjs\n/);
  assert.match(result.stdout, /sha256: shasum -a 256 apps\/desktop\/release\/Aftermath-.*-arm64\.dmg/);
  assert.match(result.stdout, /dry run: nothing was run/);
  assert.equal(existsSync(join(ROOT, "apps/desktop/release")), before);
});
