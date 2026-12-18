// electron-builder configuration for the local `.app` (plan phase 8, rulings 1, 3, 4 and 12).
// Driven by scripts/package.mjs through the programmatic `build()`; the app dir is the
// staged payload `.stage/`, which package.mjs fills first.
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_ID } from "../../scripts/app-identity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktopManifest = join(here, "package.json");
const { devDependencies } = JSON.parse(readFileSync(desktopManifest, "utf8"));

export const STAGE_DIR = join(here, ".stage");
const RELEASE_DIR = join(here, "release");
const BUILD_RESOURCES = join(here, "build");
const ENTITLEMENTS = join(BUILD_RESOURCES, "entitlements.mac.plist");

/**
 * Device panel Task 5: files that ship in `Contents/Resources` beside `app.asar`, never inside it.
 * package.mjs fills this dir (below the stage, which `files` keeps out of the asar) before `build()`.
 * The iOS device helper is a native binary the server spawns: electron-builder's signing pass signs
 * it like every other Mach-O in the bundle (hardened runtime, the entitlements below), and the
 * server finds it at `<Resources>/aftermath-device-helper` (`ios-session.ts` `helperPath`).
 */
export const EXTRA_RESOURCES_DIR_NAME = "extra-resources";
export const EXTRA_RESOURCES_DIR = join(STAGE_DIR, EXTRA_RESOURCES_DIR_NAME);
export const DEVICE_HELPER_NAME = "aftermath-device-helper";
/**
 * Computer use (owner decision 2026-12-12): the separate app that alone holds Screen Recording and
 * Accessibility (its own bundle id and signature, its own TCC identity). Signed while staging.
 */
export const COMPUTER_USE_APP_NAME = "Aftermath Computer Use.app";

/** The bundle id (scripts/app-identity.mjs, owner decision 2026-12-15). */
export { APP_ID };
export const PRODUCT_NAME = "Aftermath";

/** The installed Electron's own `dist`, so electron-builder never downloads one. */
export const ELECTRON_DIST = join(
  dirname(createRequire(desktopManifest).resolve("electron/package.json")),
  "dist",
);

const FOLDER_USAGE = "Aftermath's agents, terminals and diffs work in the project folders you add.";

/**
 * Remote access (Task 13): macOS asks before an app talks to the local network, and refuses a
 * Bonjour advert of a type the app's Info.plist does not list. `BONJOUR_SERVICES` is contracts'
 * `BONJOUR_SERVICE_TYPE`; package.mjs checks both keys in the built Info.plist against these values
 * and the contract.
 */
export const LOCAL_NETWORK_USAGE = "Aftermath lets your other Macs connect to this one over your local network when you turn on remote access.";
export const BONJOUR_SERVICES = ["_aftermath._tcp"];

/**
 * Dictation: macOS asks in the app's name before the composer's microphone opens, and before the
 * on-device recogniser runs. package.mjs checks both keys in the built Info.plist against these.
 */
export const MICROPHONE_USAGE = "Aftermath turns what you say into text in the chat composer when you dictate.";
export const SPEECH_RECOGNITION_USAGE = "Aftermath transcribes your dictation on this Mac; the audio never leaves it.";

/**
 * The app's URL scheme (CFBundleURLTypes), the iPhone app's name: the auth Worker's /done page
 * opens `aftermath://signed-in` to bring the app to the front after a sign-in, and its /join page's
 * "Open in Aftermath" opens `aftermath://join/<token>` (UI v3 P8e), which the app shows before it
 * joins (`src/app-link.ts` acts on those two links only). package.mjs checks the built Info.plist
 * against this.
 */
export const URL_SCHEMES = ["aftermath"];

/** Ruling 4. package.mjs checks the built binary against this exact table. */
export const ELECTRON_FUSES = {
  runAsNode: false,
  enableCookieEncryption: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
  loadBrowserProcessSpecificV8Snapshot: false,
  grantFileProtocolExtraPrivileges: true,
};

/**
 * Fuses this Electron carries that electron-builder's `electronFuses` cannot set (its schema
 * refuses unknown keys), left at Electron's default. package.mjs checks them with the table above,
 * so every fuse on the wire is named.
 */
export const ELECTRON_DEFAULT_FUSES = {
  wasmTrapHandlers: true,
};

/**
 * Release signing (owner 2026-12-15): the build's code-signing and notarization options come from
 * the environment, never from this file (no team id, certificate name or key is committed).
 *
 *   AFTERMATH_MAC_SIGN_IDENTITY  the identity: `-` for ad hoc, or a name (e.g. "Developer ID
 *                                Application: <Company> (<TEAMID>)"), a part of one or its SHA-1.
 *                                AFTERMATH_SIGN_IDENTITY is the older name, still read after it.
 *   APPLE_TEAM_ID                when set, the identity must be that team's Developer ID
 *                                (scripts/signing.mjs checks the keychain's, the release script the
 *                                signed app's TeamIdentifier).
 *   AFTERMATH_NOTARIZE=1         scripts/release-mac.mjs notarizes and staples (never `vp run package`).
 *   AFTERMATH_NOTARY_PROFILE     the notarytool keychain profile (`xcrun notarytool store-credentials`),
 *                                default DEFAULT_NOTARY_PROFILE: no password or key goes through the env.
 *   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER
 *                                instead of the profile (CI): an App Store Connect API key, given as
 *                                the path of its .p8 file (never its contents), its id and its issuer.
 *
 * All unset, the build is exactly as before: `identity: "-"` here, which scripts/signing.mjs
 * replaces with the keychain's Developer ID or "Aftermath Local Signing" when there is one.
 */
export const MAC_SIGN_IDENTITY_ENV = "AFTERMATH_MAC_SIGN_IDENTITY";
export const LEGACY_SIGN_IDENTITY_ENV = "AFTERMATH_SIGN_IDENTITY";
export const APPLE_TEAM_ID_ENV = "APPLE_TEAM_ID";
export const NOTARIZE_ENV = "AFTERMATH_NOTARIZE";
export const NOTARY_PROFILE_ENV = "AFTERMATH_NOTARY_PROFILE";
export const DEFAULT_NOTARY_PROFILE = "aftermath-notary";
export const NOTARY_API_KEY_ENV = "APPLE_API_KEY";
export const NOTARY_API_KEY_ID_ENV = "APPLE_API_KEY_ID";
export const NOTARY_API_ISSUER_ENV = "APPLE_API_ISSUER";
export const DEVELOPER_ID_PREFIX = "Developer ID Application: ";
const ADHOC_VALUES = new Set(["-", "adhoc", "ad-hoc"]);
/** An Apple team id: ten upper-case letters and digits. */
const TEAM_ID = /^[A-Z0-9]{10}$/;

/**
 * notarytool's credentials: `{ apiKey: { key, keyId, issuer } }` when the API key variables are
 * set (all three, and without a profile), else `{ profile }`.
 */
const notaryCredentials = (pick) => {
  const apiVars = [NOTARY_API_KEY_ENV, NOTARY_API_KEY_ID_ENV, NOTARY_API_ISSUER_ENV];
  const [key, keyId, issuer] = apiVars.map(pick);
  if (key === undefined && keyId === undefined && issuer === undefined) return { profile: pick(NOTARY_PROFILE_ENV) ?? DEFAULT_NOTARY_PROFILE };
  const missing = apiVars.filter((name) => pick(name) === undefined);
  if (missing.length > 0) throw new Error(`notarizing with an API key needs ${apiVars.join(", ")}; ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} unset`);
  if (pick(NOTARY_PROFILE_ENV) !== undefined) throw new Error(`${NOTARY_PROFILE_ENV} and ${NOTARY_API_KEY_ENV} are both set: notarize with one or the other`);
  return { apiKey: { key, keyId, issuer } };
};

/**
 * The signing and notarization options the environment asks for (pure: no keychain lookup).
 * `requested` is the identity as written (undefined when unset); `identity` is what
 * electron-builder's `mac.identity` takes: `-`, or the name without the "Developer ID Application: "
 * prefix, which electron-builder refuses and adds itself. Throws on a contradiction (a malformed
 * team id, a team or notarization with ad hoc, an AFTERMATH_NOTARIZE that is neither 0 nor 1).
 */
export const macSigningFromEnv = (env = process.env) => {
  const pick = (key) => {
    const value = env[key]?.trim();
    return value === undefined || value === "" ? undefined : value;
  };
  const requested = pick(MAC_SIGN_IDENTITY_ENV) ?? pick(LEGACY_SIGN_IDENTITY_ENV);
  const adhoc = requested !== undefined && ADHOC_VALUES.has(requested.toLowerCase());
  const teamId = pick(APPLE_TEAM_ID_ENV);
  if (teamId !== undefined && !TEAM_ID.test(teamId)) throw new Error(`${APPLE_TEAM_ID_ENV}=${teamId}: a team id is 10 upper-case letters and digits`);
  if (teamId !== undefined && adhoc) throw new Error(`${APPLE_TEAM_ID_ENV} is set but the identity is ad hoc (${requested}): an ad hoc signature has no team`);
  const notarizeValue = pick(NOTARIZE_ENV);
  if (notarizeValue !== undefined && notarizeValue !== "0" && notarizeValue !== "1") throw new Error(`${NOTARIZE_ENV}=${notarizeValue}: use 1 to notarize, 0 or unset not to`);
  const notarize = notarizeValue === "1" ? notaryCredentials(pick) : undefined;
  if (notarize !== undefined && adhoc) throw new Error(`${NOTARIZE_ENV}=1 needs a Developer ID identity, not ad hoc (${requested})`);
  const identity = requested === undefined || adhoc ? "-" : requested.startsWith(DEVELOPER_ID_PREFIX) ? requested.slice(DEVELOPER_ID_PREFIX.length) : requested;
  return { requested, adhoc, identity, teamId, notarize };
};

/**
 * The configuration for an environment. `mac.notarize` stays false whatever the env says:
 * scripts/release-mac.mjs notarizes with `notarytool` (a keychain profile or an API key) itself, so it can
 * staple the app and the DMG and print notarytool's log when Apple refuses the upload.
 * @returns {import("electron-builder").Configuration}
 */
export const builderConfig = (env = process.env) => ({
  appId: APP_ID,
  productName: PRODUCT_NAME,
  // The plan's `.stage` and `release`, below apps/desktop, written absolute: package.mjs runs
  // `build()` with `projectDir` = the stage itself, because electron-builder's node-module
  // collector also traverses `projectDir`, and from apps/desktop it shipped the desktop's own
  // workspace deps (`effect`, `@aftermath/contracts`) into the asar's root node_modules.
  directories: { app: STAGE_DIR, output: RELEASE_DIR, buildResources: BUILD_RESOURCES },
  electronVersion: devDependencies.electron,
  electronDist: ELECTRON_DIST,

  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  publish: null,

  // electron-builder 26 has no `includeSubNodeModules` (Task 0): node_modules come from its
  // dependency collector, which finds nothing for a stage root without `dependencies`, and its
  // defaults then exclude every node_modules. A positive pattern naming node_modules makes it
  // place that exclusion before the pattern, so the staged server node_modules ship.
  files: [
    "**/*",
    "packages/server/node_modules/**",
    "!**/*.map",
    "!**/*.ts",
    // TypeScript's ESM/CJS declaration flavours (`.d.mts`, `.d.cts`), never loaded at runtime.
    "!**/*.{mts,cts}",
    "!**/node_modules/node-pty/prebuilds/{win32,linux}-*/**",
    // arm64-only target: the x64 prebuild is another platform's binary too.
    "!**/node_modules/node-pty/prebuilds/darwin-x64/**",
    "!**/node_modules/node-pty/{src,deps,scripts}/**",
    // Windows-only ConPTY binaries (OpenConsole.exe): codesign refuses them, and they never run here.
    "!**/node_modules/node-pty/third_party/**",
    // Shipped beside the asar (`extraResources` below), never in it.
    `!${EXTRA_RESOURCES_DIR_NAME}/**`,
  ],

  extraResources: [{ from: EXTRA_RESOURCES_DIR, to: ".", filter: [DEVICE_HELPER_NAME, `${COMPUTER_USE_APP_NAME}/**`] }],

  protocols: [{ name: PRODUCT_NAME, schemes: URL_SCHEMES }],

  asar: true,
  asarUnpack: [
    "**/node_modules/node-pty/**",
    "**/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/**",
  ],

  mac: {
    target: [{ target: "dir", arch: ["arm64"] }],
    // Made from build/icon.svg by scripts/make-icon.mjs.
    icon: join(BUILD_RESOURCES, "icon.icns"),
    identity: macSigningFromEnv(env).identity,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    notarize: false,
    entitlements: ENTITLEMENTS,
    entitlementsInherit: ENTITLEMENTS,
    // The device helper is signed while staging, with its own entitlements (none: review I1);
    // electron-builder must not re-sign it with the app's (V8's JIT and W^X exemptions).
    // So is the computer-use app: re-signed as Aftermath it would lose its own identity.
    signIgnore: [`/Contents/Resources/${DEVICE_HELPER_NAME}$`, `/Contents/Resources/${COMPUTER_USE_APP_NAME}/`],
    extendInfo: {
      NSDocumentsFolderUsageDescription: FOLDER_USAGE,
      NSDesktopFolderUsageDescription: FOLDER_USAGE,
      NSDownloadsFolderUsageDescription: FOLDER_USAGE,
      NSRemovableVolumesUsageDescription: FOLDER_USAGE,
      NSNetworkVolumesUsageDescription: FOLDER_USAGE,
      NSLocalNetworkUsageDescription: LOCAL_NETWORK_USAGE,
      NSBonjourServices: BONJOUR_SERVICES,
      NSMicrophoneUsageDescription: MICROPHONE_USAGE,
      NSSpeechRecognitionUsageDescription: SPEECH_RECOGNITION_USAGE,
      LSMinimumSystemVersion: "14.0",
    },
  },

  electronFuses: ELECTRON_FUSES,

  // With a custom `electronDist`, electron-builder keeps Electron's `default_app.asar` (it only
  // deletes it after unpacking a downloaded zip). The app never loads it; drop it before signing.
  afterPack: async ({ appOutDir, packager }) => {
    rmSync(join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents/Resources/default_app.asar"), {
      force: true,
    });
  },
});

export default builderConfig();
