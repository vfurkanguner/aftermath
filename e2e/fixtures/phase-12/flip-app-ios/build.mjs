// Phase 12, Task 5: builds the iOS flip app (FlipApp.swift + Info.plist) for the simulator with
// Xcode's own `swiftc` (iphonesimulator SDK, arm64) and signs it ad hoc, which is all a simulator
// install needs. Nothing is installed globally; nothing leaves the build dir.
//
//   node e2e/fixtures/phase-12/flip-app-ios/build.mjs [outDir]   → prints the .app's path
//
// `buildFlipApp()` caches by the source's hash in the temp dir, so a spec builds it once.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const BUNDLE_ID = "io.aftermath.e2e.flip";
const EXECUTABLE = "AftermathFlip";
const DEPLOYMENT_TARGET = "arm64-apple-ios17.0-simulator";
const SOURCES = ["FlipApp.swift", "Info.plist"];
const BUILD_MS = 300_000;

const run = (file, args) => execFileSync(file, args, { stdio: ["ignore", "pipe", "pipe"], timeout: BUILD_MS, encoding: "utf8" });

/** Builds into `outDir`; returns the signed `.app`'s path. */
export function buildFlipAppInto(outDir) {
  rmSync(outDir, { recursive: true, force: true });
  const app = join(outDir, "AftermathFlip.app");
  mkdirSync(app, { recursive: true });
  const sdk = run("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"]).trim();
  run("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "swiftc", "-O", "-parse-as-library", "-target", DEPLOYMENT_TARGET, "-sdk", sdk, "-o", join(app, EXECUTABLE), join(here, "FlipApp.swift")]);
  execFileSync("/bin/cp", [join(here, "Info.plist"), join(app, "Info.plist")]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
  return app;
}

/** The app for this source, built once per source hash under the temp dir. */
export function buildFlipApp() {
  const hash = createHash("sha256");
  for (const f of SOURCES) hash.update(f).update(readFileSync(join(here, f)));
  const outDir = join(tmpdir(), `aftermath-flip-app-${hash.digest("hex").slice(0, 16)}`);
  const app = join(outDir, "AftermathFlip.app");
  return existsSync(join(app, EXECUTABLE)) && existsSync(join(app, "_CodeSignature")) ? app : buildFlipAppInto(outDir);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(process.argv[2] ? buildFlipAppInto(process.argv[2]) : buildFlipApp());
}
