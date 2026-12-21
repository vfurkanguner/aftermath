// node --test scripts/release-ios.test.mjs
// AFT-547: iOS TestFlight release plan, env/build-number validation, plist export compliance, and --dry-run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  altoolAuthArgs,
  DEFAULT_IOS_TEAM_ID,
  describeStep,
  IOS_EXPORT_OPTIONS,
  IOS_PBXPROJ,
  IOS_PROJECT,
  IOS_RELEASE_DIR,
  IOS_SCHEME,
  iosReleaseFromEnv,
  iosReleasePaths,
  iosReleasePlan,
  readMarketingVersion,
  uniqueBuildNumber,
  xcodeAuthArgs,
} from "./release-ios.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const API_ENV = {
  APPLE_API_KEY: "/tmp/runner/AuthKey_KEYID12345.p8",
  APPLE_API_KEY_ID: "KEYID12345",
  APPLE_API_ISSUER: "00000000-1111-2222-3333-444444444444",
};
const API_KEY = {
  key: API_ENV.APPLE_API_KEY,
  keyId: API_ENV.APPLE_API_KEY_ID,
  issuer: API_ENV.APPLE_API_ISSUER,
};

test("readMarketingVersion reads MARKETING_VERSION from the iOS Xcode project", () => {
  const pbxproj = readFileSync(join(ROOT, IOS_PBXPROJ), "utf8");
  const version = readMarketingVersion(pbxproj);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.throws(() => readMarketingVersion("no version here"), /MARKETING_VERSION/);
});

test("Info.plist declares ITSAppUsesNonExemptEncryption and ExportOptions-AppStore.plist targets App Store Connect", () => {
  const infoPlist = readFileSync(join(ROOT, "apps/ios/Config/Info.plist"), "utf8");
  assert.match(infoPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);

  const exportPlist = readFileSync(join(ROOT, IOS_EXPORT_OPTIONS), "utf8");
  assert.match(exportPlist, /<key>method<\/key>\s*<string>app-store-connect<\/string>/);
  assert.match(exportPlist, /<key>signingStyle<\/key>\s*<string>automatic<\/string>/);
  assert.match(exportPlist, new RegExp(`<key>teamID<\\/key>\\s*<string>${DEFAULT_IOS_TEAM_ID}<\\/string>`));
  assert.match(exportPlist, /<key>manageAppVersionAndBuildNumber<\/key>\s*<false\/>/);
});

test("uniqueBuildNumber prefers explicit flag, then IOS_BUILD_NUMBER, GITHUB_RUN_NUMBER, else UTC timestamp", () => {
  const fixed = new Date("2026-12-21T15:09:00.000Z");
  assert.equal(uniqueBuildNumber({}, undefined, fixed), "202612211509");
  assert.equal(uniqueBuildNumber({ GITHUB_RUN_NUMBER: "42" }, undefined, fixed), "42");
  assert.equal(uniqueBuildNumber({ GITHUB_RUN_NUMBER: "42", IOS_BUILD_NUMBER: "99" }, undefined, fixed), "99");
  assert.equal(uniqueBuildNumber({ IOS_BUILD_NUMBER: "99" }, "123", fixed), "123");
  assert.throws(() => uniqueBuildNumber({ IOS_BUILD_NUMBER: "0" }), /positive integer/);
  assert.throws(() => uniqueBuildNumber({ IOS_BUILD_NUMBER: "1.2" }), /positive integer/);
});

test("iosReleaseFromEnv validates credentials, team id, and upload toggles", () => {
  const fixed = new Date("2026-12-21T15:09:00.000Z");
  const full = iosReleaseFromEnv(API_ENV, [], fixed);
  assert.deepEqual(full, {
    dryRun: false,
    upload: true,
    teamId: DEFAULT_IOS_TEAM_ID,
    apiKey: API_KEY,
    buildNumber: "202612211509",
  });
  // APPLE_API_ISSUER_ID alias (as used in release-mac.yml secrets) works too.
  const alias = iosReleaseFromEnv({ APPLE_API_KEY: API_ENV.APPLE_API_KEY, APPLE_API_KEY_ID: API_ENV.APPLE_API_KEY_ID, APPLE_API_ISSUER_ID: API_ENV.APPLE_API_ISSUER }, ["--dry-run", "--build-number=77"]);
  assert.equal(alias.dryRun, true);
  assert.equal(alias.buildNumber, "77");
  assert.equal(alias.apiKey.issuer, API_ENV.APPLE_API_ISSUER);

  // Skip-upload allows running without an API key.
  assert.equal(iosReleaseFromEnv({}, ["--skip-upload"]).upload, false);
  assert.equal(iosReleaseFromEnv({ AFTERMATH_IOS_UPLOAD: "0" }).upload, false);

  // Missing or half-set API key, bad team id, or bad toggle fail cleanly.
  assert.throws(() => iosReleaseFromEnv({}), /requires APPLE_API_KEY/);
  assert.throws(() => iosReleaseFromEnv({ APPLE_API_KEY: "/tmp/k.p8" }, ["--skip-upload"]), /APPLE_API_KEY_ID, APPLE_API_ISSUER are unset/);
  assert.throws(() => iosReleaseFromEnv({ ...API_ENV, APPLE_TEAM_ID: "bad" }), /10 upper-case letters/);
  assert.throws(() => iosReleaseFromEnv({ ...API_ENV, AFTERMATH_IOS_UPLOAD: "yes" }), /use 1 to upload or 0 to skip/);
});

test("iosReleasePlan builds archive, export, and TestFlight upload steps with API key auth", () => {
  const steps = iosReleasePlan({ teamId: DEFAULT_IOS_TEAM_ID, version: "0.0.8", buildNumber: "42", apiKey: API_KEY, upload: true });
  assert.deepEqual(
    steps.map((s) => s.label),
    ["archive iOS app", "export App Store IPA", "upload to TestFlight"],
  );
  const paths = iosReleasePaths("0.0.8", "42");
  assert.deepEqual(steps[0].run, [
    "xcodebuild",
    "archive",
    "-project",
    IOS_PROJECT,
    "-scheme",
    IOS_SCHEME,
    "-configuration",
    "Release",
    "-destination",
    "generic/platform=iOS",
    "-archivePath",
    paths.archive,
    `DEVELOPMENT_TEAM=${DEFAULT_IOS_TEAM_ID}`,
    "MARKETING_VERSION=0.0.8",
    "CURRENT_PROJECT_VERSION=42",
    "-allowProvisioningUpdates",
    ...xcodeAuthArgs(API_KEY),
  ]);
  assert.deepEqual(steps[1].run, [
    "xcodebuild",
    "-exportArchive",
    "-archivePath",
    paths.archive,
    "-exportOptionsPlist",
    IOS_EXPORT_OPTIONS,
    "-exportPath",
    paths.exportDir,
    "-allowProvisioningUpdates",
    ...xcodeAuthArgs(API_KEY),
  ]);
  assert.deepEqual(steps[2].run, ["xcrun", "altool", "--upload-app", "--type", "ios", "-f", paths.ipa, ...altoolAuthArgs(API_KEY)]);

  const localOnly = iosReleasePlan({ teamId: DEFAULT_IOS_TEAM_ID, version: "0.0.8", buildNumber: "42", apiKey: undefined, upload: false });
  assert.deepEqual(
    localOnly.map((s) => s.label),
    ["archive iOS app", "export App Store IPA"],
  );
  assert.throws(() => iosReleasePlan({ teamId: DEFAULT_IOS_TEAM_ID, version: "0.0.8", buildNumber: "42", apiKey: undefined, upload: true }), /requires an App Store Connect API key/);
  for (const step of steps) assert.doesNotMatch(describeStep(step), /BEGIN PRIVATE KEY|password/i);
});

test("dry run prints the full plan and touches nothing on disk", { skip: process.platform !== "darwin" }, () => {
  const before = existsSync(join(ROOT, IOS_RELEASE_DIR));
  const result = spawnSync(process.execPath, ["scripts/release-ios.mjs", "--dry-run", "--build-number", "501"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...API_ENV },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Aftermath iOS \d+\.\d+\.\d+ \(501\); team W2PV8U8APL; upload on \(API key KEYID12345\)/);
  assert.match(result.stdout, /dry run 1\/3 archive iOS app: xcodebuild archive .*CURRENT_PROJECT_VERSION=501 -allowProvisioningUpdates/);
  assert.match(result.stdout, /dry run 2\/3 export App Store IPA: xcodebuild -exportArchive .*-exportOptionsPlist apps\/ios\/Config\/ExportOptions-AppStore\.plist/);
  assert.match(result.stdout, /dry run 3\/3 upload to TestFlight: xcrun altool --upload-app --type ios -f apps\/ios\/build\/release\/export\/Aftermath\.ipa --apiKey KEYID12345/);
  assert.match(result.stdout, /dry run: nothing was run/);
  assert.equal(existsSync(join(ROOT, IOS_RELEASE_DIR)), before);
});
