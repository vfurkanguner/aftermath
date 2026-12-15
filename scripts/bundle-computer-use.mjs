#!/usr/bin/env node
// Computer use (owner decision 2026-12-12): wraps the built `aftermath-computer-use` executable in
// "Aftermath Computer Use.app" (bundle id co.getaftermath.computer-use), the separate identity that
// alone holds Screen Recording and Accessibility. Signed ad hoc here (dev); scripts/package.mjs signs
// the copy it ships again with the app's identity and the hardened runtime.
//
//   node scripts/bundle-computer-use.mjs   (run by the root build:device-helper script, after swift build)
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPUTER_USE_BUNDLE_ID } from "./app-identity.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const COMPUTER_USE_APP = "Aftermath Computer Use.app";
export const COMPUTER_USE_EXECUTABLE = "aftermath-computer-use";
export { COMPUTER_USE_BUNDLE_ID };
const RELEASE = join(ROOT, "apps/device-helper/.build/release");
const PLIST = join(ROOT, "apps/device-helper/ComputerUse/Info.plist");

/** Builds the bundle at `<release>/Aftermath Computer Use.app`; returns its path. */
export const bundleComputerUse = (release = RELEASE) => {
  const binary = join(release, COMPUTER_USE_EXECUTABLE);
  if (!existsSync(binary)) throw new Error(`${binary} is missing (swift build -c release --package-path apps/device-helper builds it)`);
  const app = join(release, COMPUTER_USE_APP);
  rmSync(app, { recursive: true, force: true });
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  copyFileSync(PLIST, join(app, "Contents/Info.plist"));
  const exe = join(app, "Contents/MacOS", COMPUTER_USE_EXECUTABLE);
  copyFileSync(binary, exe);
  chmodSync(exe, 0o755);
  execFileSync("codesign", ["--force", "--sign", "-", "--identifier", COMPUTER_USE_BUNDLE_ID, app], { stdio: "inherit" });
  return app;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = bundleComputerUse();
  console.log(`bundled ${app}`);
}
