// Aftermath's release identity (owner decision 2026-12-15: bundle id co.getaftermath, signed by
// Soldd E-Ticaret, team W2PV8U8APL). The one place the build scripts and the electron-builder config
// read the Mac ids from. The server and contracts read them from
// packages/contracts/src/app-identity.ts; scripts/package.mjs checks the two agree.
//
// Changing an id after users install the app resets their macOS grants and Keychain items. The move
// from `local.aftermath.desktop` / `local.aftermath.computer-use` did that once: macOS asks again for
// Local Network (Aftermath), Accessibility and Screen Recording (Aftermath Computer Use), and Keychain
// items the old signature made may ask once. The data folder (~/Library/Application Support/Aftermath,
// apps/desktop/src/profile.ts) does not depend on the id; a release update quits the old id too.
//
// The iPhone app is `co.getaftermath.ios`, not `co.getaftermath`: the Mac app is a Developer ID app
// (no App Store record to share), and an App ID is one per team for every platform, so an iPhone
// `co.getaftermath` would take the id the Mac app needs once it registers one (push, iCloud).

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The Mac app's bundle id. */
export const APP_ID = "co.getaftermath";
/** electron-builder names the Electron helpers `<appId>.helper` (the server runs in this one). */
export const APP_HELPER_ID = `${APP_ID}.helper`;
/** "Aftermath Computer Use.app": its own bundle id and code identifier, its own TCC identity. */
export const COMPUTER_USE_BUNDLE_ID = `${APP_ID}.computer-use`;

/**
 * The files that spell the ids out in their own language (TypeScript, Swift, a plist), each with
 * the value it must hold. package.mjs refuses to package when one of them disagrees.
 */
export const IDENTITY_COPIES = [
  { file: "packages/contracts/src/app-identity.ts", pattern: /export const APP_BUNDLE_ID = "([^"]+)";/, want: APP_ID },
  { file: "apps/device-helper/Sources/ComputerUse/Caller.swift", pattern: /let serverIdentifiers: Set<String> = \["([^"]+)"\]/, want: APP_HELPER_ID },
  { file: "apps/device-helper/Sources/ComputerUse/Caller.swift", pattern: /let computerUseIdentifier = "([^"]+)"/, want: COMPUTER_USE_BUNDLE_ID },
  { file: "apps/device-helper/ComputerUse/Info.plist", pattern: /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/, want: COMPUTER_USE_BUNDLE_ID },
];

/** One line per copy that does not hold its id (empty: all agree). */
export const identityMismatches = (root, read = (file) => readFileSync(join(root, file), "utf8")) =>
  IDENTITY_COPIES.flatMap(({ file, pattern, want }) => {
    const got = pattern.exec(read(file))?.[1];
    return got === want ? [] : [`${file} has ${got ?? "no id"}, want ${want}`];
  });
