#!/usr/bin/env node
// A TestFlight / App Store release of the iPhone app (AFT-547): archive co.getaftermath.ios with
// xcodebuild + -allowProvisioningUpdates (App Store Connect API key), export the signed IPA via
// ExportOptions-AppStore.plist, and upload it to TestFlight with xcrun altool.
//
// Usage: node scripts/release-ios.mjs [--dry-run] [--skip-upload] [--build-number <n>]    (pnpm release:ios)
//
//   APPLE_TEAM_ID      10-character Apple team id (default W2PV8U8APL)
//   APPLE_API_KEY      path to the App Store Connect API .p8 key file
//   APPLE_API_KEY_ID   the API key's id
//   APPLE_API_ISSUER   the API key's issuer UUID
//   IOS_BUILD_NUMBER   unique positive integer build number (else GITHUB_RUN_NUMBER, else UTC YYYYMMDDHHmm)
//   AFTERMATH_IOS_UPLOAD=0  archive and export only, without uploading to TestFlight
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_IOS_TEAM_ID = "W2PV8U8APL";
export const IOS_PROJECT = "apps/ios/Aftermath.xcodeproj";
export const IOS_PBXPROJ = `${IOS_PROJECT}/project.pbxproj`;
export const IOS_SCHEME = "Aftermath";
export const IOS_EXPORT_OPTIONS = "apps/ios/Config/ExportOptions-AppStore.plist";
export const IOS_RELEASE_DIR = "apps/ios/build/release";
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const BUILD_NUM_RE = /^[1-9]\d{0,17}$/;

class ReleaseError extends Error {}
const log = (line) => console.log(`[release-ios] ${line}`);
const fail = (message) => {
  throw new ReleaseError(message);
};

const trimmed = (value) => {
  const s = typeof value === "string" ? value.trim() : "";
  return s === "" ? undefined : s;
};

/** Reads the app target's MARKETING_VERSION from project.pbxproj. */
export const readMarketingVersion = (pbxprojText) => {
  const match = /MARKETING_VERSION\s*=\s*([0-9]+(?:\.[0-9]+)*)\s*;/.exec(pbxprojText);
  if (match === null) fail(`could not read MARKETING_VERSION from ${IOS_PBXPROJ}`);
  return match[1];
};

/**
 * Unique positive integer build number per upload: explicit flag/IOS_BUILD_NUMBER, else
 * GITHUB_RUN_NUMBER, else UTC timestamp YYYYMMDDHHmm (always increases between runs).
 */
export const uniqueBuildNumber = (env = {}, explicit = undefined, now = new Date()) => {
  const raw = trimmed(explicit) ?? trimmed(env.IOS_BUILD_NUMBER) ?? trimmed(env.GITHUB_RUN_NUMBER);
  if (raw !== undefined) {
    if (!BUILD_NUM_RE.test(raw)) fail(`build number "${raw}" must be a positive integer`);
    return raw;
  }
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
};

const parseBuildNumberArg = (argv) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--build-number") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) fail("--build-number expects a positive integer");
      return next;
    }
    if (argv[i].startsWith("--build-number=")) return argv[i].slice("--build-number=".length);
  }
  return undefined;
};

/** Parses and validates iOS release env and CLI flags without touching disk or spawning tools. */
export const iosReleaseFromEnv = (env = {}, argv = [], now = new Date()) => {
  const dryRun = argv.includes("--dry-run");
  const skipUploadFlag = argv.includes("--skip-upload");
  const uploadEnv = trimmed(env.AFTERMATH_IOS_UPLOAD);
  if (uploadEnv !== undefined && uploadEnv !== "0" && uploadEnv !== "1") {
    fail(`AFTERMATH_IOS_UPLOAD="${uploadEnv}": use 1 to upload or 0 to skip`);
  }
  const upload = !skipUploadFlag && uploadEnv !== "0";

  const teamId = trimmed(env.APPLE_TEAM_ID) ?? DEFAULT_IOS_TEAM_ID;
  if (!TEAM_ID_RE.test(teamId)) fail(`APPLE_TEAM_ID="${teamId}": expected 10 upper-case letters and digits`);

  const key = trimmed(env.APPLE_API_KEY);
  const keyId = trimmed(env.APPLE_API_KEY_ID);
  const issuer = trimmed(env.APPLE_API_ISSUER) ?? trimmed(env.APPLE_API_ISSUER_ID);
  const parts = [
    ["APPLE_API_KEY", key],
    ["APPLE_API_KEY_ID", keyId],
    ["APPLE_API_ISSUER", issuer],
  ];
  const present = parts.filter(([, v]) => v !== undefined);
  let apiKey;
  if (present.length > 0) {
    const missing = parts.filter(([, v]) => v === undefined).map(([k]) => k);
    if (missing.length > 0) fail(`partial App Store Connect API key: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} unset`);
    apiKey = { key, keyId, issuer };
  } else if (upload) {
    fail("uploading to TestFlight requires APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER (or pass --skip-upload)");
  }

  const buildNumber = uniqueBuildNumber(env, parseBuildNumberArg(argv), now);
  return { dryRun, upload, teamId, apiKey, buildNumber };
};

/** Output paths below apps/ios/build/release (git-ignored). */
export const iosReleasePaths = (version, buildNumber) => ({
  dir: IOS_RELEASE_DIR,
  archive: `${IOS_RELEASE_DIR}/Aftermath-${version}-${buildNumber}.xcarchive`,
  exportDir: `${IOS_RELEASE_DIR}/export`,
  ipa: `${IOS_RELEASE_DIR}/export/${IOS_SCHEME}.ipa`,
  exportOptions: IOS_EXPORT_OPTIONS,
});

/** App Store Connect API key flags for xcodebuild (-allowProvisioningUpdates cloud signing). */
export const xcodeAuthArgs = (apiKey) =>
  apiKey === undefined
    ? []
    : ["-authenticationKeyPath", apiKey.key, "-authenticationKeyID", apiKey.keyId, "-authenticationKeyIssuerID", apiKey.issuer];

/** App Store Connect API key flags for xcrun altool --upload-app. */
export const altoolAuthArgs = (apiKey) => ["--apiKey", apiKey.keyId, "--apiIssuer", apiKey.issuer];

/**
 * Pure release plan shared by --dry-run, execution and unit tests:
 * 1) xcodebuild archive (Release, generic/platform=iOS, unique CURRENT_PROJECT_VERSION, -allowProvisioningUpdates)
 * 2) xcodebuild -exportArchive (App Store Connect distribution via ExportOptions-AppStore.plist)
 * 3) xcrun altool --upload-app (when upload is enabled; requires apiKey)
 */
export const iosReleasePlan = ({ teamId, version, buildNumber, apiKey, upload = true }) => {
  if (upload && apiKey === undefined) fail("upload step requires an App Store Connect API key");
  const paths = iosReleasePaths(version, buildNumber);
  const auth = xcodeAuthArgs(apiKey);
  const steps = [
    {
      label: "archive iOS app",
      run: [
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
        `DEVELOPMENT_TEAM=${teamId}`,
        `MARKETING_VERSION=${version}`,
        `CURRENT_PROJECT_VERSION=${buildNumber}`,
        "-allowProvisioningUpdates",
        ...auth,
      ],
    },
    {
      label: "export App Store IPA",
      run: [
        "xcodebuild",
        "-exportArchive",
        "-archivePath",
        paths.archive,
        "-exportOptionsPlist",
        paths.exportOptions,
        "-exportPath",
        paths.exportDir,
        "-allowProvisioningUpdates",
        ...auth,
      ],
    },
  ];
  if (upload) {
    steps.push({
      label: "upload to TestFlight",
      upload: { ipa: paths.ipa, apiKey },
      run: ["xcrun", "altool", "--upload-app", "--type", "ios", "-f", paths.ipa, ...altoolAuthArgs(apiKey)],
    });
  }
  return steps;
};

/** One readable line per step for --dry-run (never logs key material). */
export const describeStep = (step) =>
  `${step.label}: ${step.run.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;

const abs = (p) => resolve(ROOT, p);
const absArg = (a) => (a.startsWith("apps/ios/") ? abs(a) : a);

/**
 * xcrun altool looks up `AuthKey_<keyId>.p8` inside `API_PRIVATE_KEYS_DIR`. Prepare a private temp
 * directory with that exact filename when the key path has another name, and remove it afterwards.
 */
const withAltoolKeyDir = (apiKey, fn) => {
  const expected = `AuthKey_${apiKey.keyId}.p8`;
  const keyPath = abs(apiKey.key);
  if (basename(keyPath) === expected) return fn(dirname(keyPath));
  const dir = mkdtempSync(join(tmpdir(), "aftermath-ios-key-"));
  try {
    copyFileSync(keyPath, join(dir, expected));
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const runStep = (step) => {
  const [cmd, ...args] = step.run.map(absArg);
  const exec = (extraEnv = {}) => {
    const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...extraEnv } });
    if (result.error) fail(`${step.label}: ${result.error.message}`);
    if (result.status !== 0) fail(`${step.label}: ${cmd} exited ${result.status ?? result.signal}`);
  };
  if (step.upload !== undefined) {
    if (!existsSync(abs(step.upload.ipa))) fail(`${step.upload.ipa} was not produced`);
    withAltoolKeyDir(step.upload.apiKey, (dir) => exec({ API_PRIVATE_KEYS_DIR: dir }));
    return;
  }
  exec();
};

const main = async () => {
  if (process.platform !== "darwin") fail("an iOS release is built on macOS with Xcode");
  const version = readMarketingVersion(readFileSync(abs(IOS_PBXPROJ), "utf8"));
  const opts = iosReleaseFromEnv(process.env, process.argv.slice(2));
  const steps = iosReleasePlan({ ...opts, version });
  const paths = iosReleasePaths(version, opts.buildNumber);

  log(`Aftermath iOS ${version} (${opts.buildNumber}); team ${opts.teamId}; upload ${opts.upload ? `on (API key ${opts.apiKey.keyId})` : "off"}`);
  if (opts.apiKey !== undefined && !opts.dryRun && !existsSync(abs(opts.apiKey.key))) {
    fail(`APPLE_API_KEY=${opts.apiKey.key}: no such file (the .p8 key's path)`);
  }

  if (opts.dryRun) {
    for (const [i, step] of steps.entries()) log(`dry run ${i + 1}/${steps.length} ${describeStep(step)}`);
    log("dry run: nothing was run");
    return;
  }

  rmSync(abs(paths.dir), { recursive: true, force: true });
  mkdirSync(abs(paths.dir), { recursive: true });
  for (const [i, step] of steps.entries()) {
    log(`${i + 1}/${steps.length} ${step.label}`);
    runStep(step);
  }
  log(`done: ${paths.ipa}`);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`[release-ios] FAIL ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
