// Which operating systems each e2e spec can prove something on (AFT-631): the one place the suite
// states a platform need, instead of ad hoc `process.platform` checks in the specs.
//
// Runner machines (AFT-627) may be Macs or Linux boxes. A Linux run of a Mac-only path (the
// Electron app, the seatbelt, the Keychain, Xcode, the iOS simulator, Mac packaging) proves nothing
// about the Mac app, so such a spec is never run there: the Playwright config leaves it out on an OS
// it does not list, and the board's selection (`scripts/board-e2e/select.mjs`) lists it as not run
// with its reason. Everything else runs on Linux too, so a Linux runner can carry it.
//
// The default is macOS: a spec runs on Linux only when it is listed in `LINUX_SPECS`, with why
// (in-process server, contract or worker code, the headless server and cloud host, or the e2e
// harness itself: nothing that launches the Electron app or needs a Mac tool). A new spec that
// launches the app needs no entry. A Linux-capable spec with one Mac-only test marks that test with
// `needsMac` (helpers/platform.ts), whose reasons are `MAC_ONLY_TESTS` here.
//
// Plain JavaScript: the Playwright config, `e2e/run.mjs` and `scripts/board-e2e` read it too.

/** The words of `process.platform` a declaration uses. */
export const MAC = "darwin";
export const LINUX = "linux";
export const RUNNER_OSES = [MAC, LINUX];

/** How each OS reads in a reason. */
export const OS_NAMES = { [MAC]: "macOS", [LINUX]: "Linux" };

/** Why a spec not otherwise declared is macOS only. */
export const ELECTRON_APP_REASON = "launches the Electron app (the Mac app's e2e)";

/**
 * The specs (paths under e2e/, `/`-separated) that run on macOS and Linux alike, each with why a
 * Linux run proves the same thing.
 */
export const LINUX_SPECS = {
  "aft-564-merged-dependency.spec.ts": "the dispatcher's dependency rules, in-process server code",
  "aft-606-dependency-chains-goals.spec.ts": "the dispatcher's dependency chains and goals, in-process server code",
  "phase-13-dispatcher-picker.spec.ts": "the dispatcher's picker, in-process server code",
  "phase-13-dispatcher-reachable.spec.ts": "the dispatcher's reachability, in-process server code",
  "auth-worker.spec.ts": "the auth Worker, in-process (Workers runtime code)",
  "auth-worker-pages.spec.ts": "the auth Worker's pages in the capture browser (Chromium)",
  "share-pages.spec.ts": "a shared artifact's link on the auth Worker's share host, in the capture browser (Chromium)",
  "cloud-4-teams.spec.ts": "the auth Worker's teams and cloud hosts, in-process",
  "cloud-1-headless.spec.ts": "the headless server and the cloud host (a Linux host's own path)",
  "own-server-cli.spec.ts": "the own-server CLI and install.sh (Linux and macOS)",
  "direct-path-local-worker.spec.ts": "the direct path's Noise transport, in-process",
  "relay-local-worker.spec.ts": "the relay link's Noise transport, in-process",
  "board-outside-checks.spec.ts": "the board's outside checks (its iPhone build test is macOS only: MAC_ONLY_TESTS)",
  "board-e2e-ios-specs.spec.ts": "the board's iOS spec selection (git and text only)",
  "board-e2e-lane-died.spec.ts": "the e2e runner's lanes (Node only)",
  "e2e-artifacts-untracked.spec.ts": "the e2e artifacts' git ignores",
  "e2e-device-lock-wait.spec.ts": "the e2e runner's device lock (Node only)",
  "aft-631-platform-needs.spec.ts": "the platform declarations, the checks CLI and the board's selection (Node only)",
  "e2e-power-log.spec.ts": "the e2e runner's sleep check (its real power log test is macOS only: MAC_ONLY_TESTS)",
};

/**
 * Specs that launch no Electron app and still need macOS, with what they need (the rest of the
 * macOS-only specs launch the app: `ELECTRON_APP_REASON`).
 */
export const MAC_SPECS = {
  "ios/aftermathkit-anyfile.spec.ts": "AftermathKit's tests use Foundation's file coordination (swift test)",
  "ios/iphone-account-sign-in.spec.ts": "AftermathKit and the iPhone app build with Xcode",
  "ios/iphone-sim.spec.ts": "the iOS simulator (Xcode)",
  "release-mac-workflow.spec.ts": "Mac packaging, signing and notarization (release-mac.mjs runs on macOS arm64 only)",
};

/** Tests of a Linux-capable spec that need macOS, by key (`needsMac(key)`), with what they need. */
export const MAC_ONLY_TESTS = {
  powerLog: "the power log is `pmset -g log`",
  iosSimulatorBuild: "the iPhone app's simulator build needs Xcode's iphonesimulator SDK",
};

/** One spec's platform need: the OSes it runs on and why. */
export function specPlatform(spec) {
  if (Object.hasOwn(LINUX_SPECS, spec)) return { os: [MAC, LINUX], reason: LINUX_SPECS[spec] };
  if (Object.hasOwn(MAC_SPECS, spec)) return { os: [MAC], reason: MAC_SPECS[spec] };
  return { os: [MAC], reason: ELECTRON_APP_REASON };
}

/** Whether `spec` runs on `os` (`process.platform`). */
export const specRunsOn = (spec, os) => specPlatform(spec).os.includes(os);

/** Why `spec` is not run on `os`, or null when it is. */
export function platformSkipReason(spec, os) {
  const { os: oses, reason } = specPlatform(spec);
  if (oses.includes(os)) return null;
  return `needs ${oses.map((o) => OS_NAMES[o] ?? o).join(" or ")}: ${reason}; not run on this ${OS_NAMES[os] ?? os} machine`;
}

/** Of `specs`, those that do not run on `os` (the Playwright config's `testIgnore` there). */
export const specsNotFor = (specs, os) => specs.filter((s) => !specRunsOn(s, os));

/** Why a Mac-only test is skipped on `os`, or null on macOS. */
export function macOnlyTestSkipReason(key, os) {
  if (os === MAC) return null;
  return `needs macOS: ${MAC_ONLY_TESTS[key]}`;
}
