/**
 * Sign-in 4 (spec 2026-12-11, "iPhone"): the phone signs in to the Aftermath account through the
 * auth Worker, lists the account's Macs (`/directory/macs`) and joins one over Noise IK pinned to its
 * `noise_pub`, carrying its Worker ID token in message 1. QR pairing stays.
 *
 * The review asked the Test stage to:
 *  1. run the AftermathKit unit tests, in particular the account ones (token store, PKCE, the Mac
 *     directory, admission over Noise, and `testAnAccountHostIsNeverDialedInPlaintext`);
 *  2. build the app target without `AFTERMATH_AUTH_URL` (the app then uses auth.getaftermath.co)
 *     and with it set.
 *
 * (1) runs `swift test` and reads the XCTest log suite by suite and test by test. (2) builds the
 * app twice for the simulator and reads the built Info.plist: unset, `AftermathAuthURL` is empty
 * (the app's `AccountConfig.resolve` then uses https://auth.getaftermath.co, and `none` turns
 * sign-in off: both unit-tested in AftermathKit); set in the environment, it is the Worker's URL, as
 * `Config/Aftermath.xcconfig` documents.
 *
 * How this can fail: the package or the app doesn't build; an account test fails or is not run; the
 * Worker URL from the environment does not reach the bundle, or reaches it when unset.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { macOnlySpec } from "../helpers/platform";
import { packagesArgs, prepareSwiftPackages } from "../../scripts/board-e2e/swiftpm-cache.mjs";

const IOS = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/ios");
const KIT = join(IOS, "AftermathKit");
const BUILD_MS = 15 * 60_000;
const WORKER_URL = "https://auth.e2e.example";

macOnlySpec("ios/iphone-account-sign-in.spec.ts");

const swiftLog = (args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
  const run = spawnSync(args[0]!, args.slice(1), { cwd, env, encoding: "utf8", timeout: BUILD_MS, maxBuffer: 256 * 1024 * 1024 });
  return { run, log: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
};

test("iphone-account-kit-swift-tests", async () => {
  test.setTimeout(BUILD_MS + 60_000);
  const scratch = mkdtempSync(join(tmpdir(), "aftermathkit-account-"));
  try {
    // `--disable-sandbox`: SwiftPM's manifest sandbox can't start when the run is itself sandboxed.
    const { run, log } = swiftLog(["swift", "test", "--disable-sandbox", "--scratch-path", scratch], KIT);
    test.info().attach("swift-test.log", { body: log, contentType: "text/plain" });

    expect(run.error, "swift test ran").toBeUndefined();
    expect(run.status, `swift test passed:\n${log.slice(-4000)}`).toBe(0);
    expect(log).toMatch(/Test Suite 'All tests' passed/);
    expect(log).not.toMatch(/error: -\[AftermathKitTests\./);

    // Every account suite ran and passed.
    for (const suite of ["AccountConfigTests", "PKCETests", "AccountTokenTests", "AccountServiceTests", "MacListTests", "AdmissionTests", "AccountHostTests"]) {
      expect(log, `${suite} passed`).toMatch(new RegExp(`Test Suite '${suite}' passed`));
    }
    // The tests the review named, by name.
    const named = [
      // token store
      "AccountTokenTests testStoreKeepsOneSessionPerWorker",
      "AccountTokenTests testStoreDoesNotTouchHostsOrKeys",
      "AccountTokenTests testTokenAnswerIsChecked",
      "AccountServiceTests testARefusedRefreshTokenSignsOut",
      "AccountServiceTests testConcurrentCallersShareOneRefresh",
      "AccountServiceTests testSignOutRevokesAtTheWorkerAndForgets",
      // PKCE
      "PKCETests testRFC7636Vector",
      "PKCETests testFreshVerifiersFitTheWorkersRules",
      "PKCETests testCallbackChecksStateAndIssuer",
      // the Mac directory
      "MacListTests testParsesTheDirectoryAndSkipsUnusableRows",
      "MacListTests testEntriesMarkMacsAlreadyOnThisPhoneNewestFirst",
      "AccountServiceTests testMacListRetriesOnceWithAFreshToken",
      // push through the auth Worker (AFT-552): register, prove the token with the silent push's
      // code, and take it off the account on sign-out
      "AccountServiceTests testPushRegistrationSendsTheHexTokenAndPairedHostsToTheWorker",
      "AccountServiceTests testPushConfirmationPostsTheSilentPushCodeAndRetriesOnceWithAFreshToken",
      "AccountServiceTests testSignOutRemovesThePushTokenFromTheAccountBeforeRevoking",
      "AccountServiceTests testOnlyAWellFormedChallengeCodeIsRead",
      // admission over Noise
      "AdmissionTests testRequestCarriesTheTokenAndKeys",
      "AdmissionTests testAdmitsOverNoisePinnedToTheDirectoryKey",
      "AdmissionTests testAnotherKeyAtTheAddressNeverSeesTheToken",
      "AdmissionTests testRefusedWhenTheMacDropsTheHandshake",
      "AdmissionTests testUnreachableWhenNoRouteConnects",
      // account hosts are Noise only
      "AccountHostTests testAnAccountHostIsNeverDialedInPlaintext",
      "AccountHostTests testHelloWithoutAPinnedSigningKeyChecksTheIdOnly",
      "AccountHostTests testOldStoredHostsDecodeAsQRHosts",
      // the Worker URL: unset is auth.getaftermath.co, a build setting overrides it, `none` is off
      "AccountConfigTests testTheBuildSettingDefaultsToAftermathsWorker",
      "AccountConfigTests testTheBuildSettingOverridesTheDefault",
      "AccountConfigTests testUnsetOrUnsafeMeansNoAccountSignIn",
    ];
    for (const name of named) {
      const [suite, method] = name.split(" ");
      expect(log, `${name} passed`).toMatch(new RegExp(`AftermathKitTests\\.${suite} ${method}\\]' passed`));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Builds the app for the simulator into its own DerivedData and returns the built Info.plist's `AftermathAuthURL`. */
const buildApp = (label: string, env: NodeJS.ProcessEnv): string => {
  const derived = mkdtempSync(join(tmpdir(), `aftermath-ios-${label}-`));
  // AFT-623: the Swift packages from the shared cache, never fetched (the Test stage has no DNS).
  const packages = prepareSwiftPackages({ root: resolve(IOS, "../.."), dest: join(derived, "SourcePackages") });
  expect(packages.error, "the shared Swift package cache").toBeUndefined();
  const { run, log } = swiftLog(
    [
      "xcrun", "xcodebuild", "build",
      "-project", join(IOS, "Aftermath.xcodeproj"),
      "-scheme", "Aftermath",
      "-configuration", "Debug",
      "-destination", "generic/platform=iOS Simulator",
      "-derivedDataPath", derived,
      ...packagesArgs(packages.dir as string),
      "CODE_SIGNING_ALLOWED=NO",
    ],
    IOS,
    env,
  );
  test.info().attach(`xcodebuild-${label}.log`, { body: log.slice(-200_000), contentType: "text/plain" });
  expect(run.error, `xcodebuild (${label}) ran`).toBeUndefined();
  expect(run.status, `xcodebuild (${label}) succeeded:\n${log.slice(-4000)}`).toBe(0);
  expect(log).toMatch(/\*\* BUILD SUCCEEDED \*\*/);
  const plist = join(derived, "Build/Products/Debug-iphonesimulator/Aftermath.app/Info.plist");
  expect(existsSync(plist), `built ${plist}`).toBe(true);
  const read = spawnSync("plutil", ["-extract", "AftermathAuthURL", "raw", "-o", "-", plist], { encoding: "utf8" });
  expect(read.status, `Info.plist has AftermathAuthURL: ${read.stderr}`).toBe(0);
  rmSync(derived, { recursive: true, force: true });
  return read.stdout.trim();
};

test("iphone-app-builds-without-and-with-worker-url", async () => {
  test.setTimeout(2 * BUILD_MS + 60_000);
  // A developer's gitignored Local.xcconfig outranks the environment: then the ENV leg proves nothing.
  test.skip(existsSync(join(IOS, "Config/Local.xcconfig")), "Config/Local.xcconfig sets AFTERMATH_AUTH_URL here; the ENV path can't be checked");

  const unset = { ...process.env };
  delete unset.AFTERMATH_AUTH_URL;
  // Unset: the key is there but empty, so the app uses its default Worker (auth.getaftermath.co).
  expect(buildApp("default-worker", unset), "no Worker URL baked in").toBe("");

  // Set from the environment: the Worker's URL reaches the bundle.
  expect(buildApp("with-worker", { ...process.env, AFTERMATH_AUTH_URL: WORKER_URL }), "the Worker URL from ENV").toBe(WORKER_URL);
});
