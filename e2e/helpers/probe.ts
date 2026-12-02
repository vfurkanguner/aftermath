import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPackageWithOptions, extractAll, getRawHeader, listPackage, statFile } from "@electron/asar";
import {
  APP_PATH,
  ASAR_REL,
  HIDE_WINDOW_SOURCE,
  PROBE_APP,
  PROBE_BOOTSTRAP_SOURCE,
  PROBE_HIDING_PROOF,
  PROBE_SOURCE_FILE,
  repoRoot,
  sha256File,
} from "./target";

const FRAMEWORK_REL = "Contents/Frameworks/Electron Framework.framework";
const CODESIGN = "/usr/bin/codesign";
const DITTO = "/usr/bin/ditto";
const AD_HOC = "-";
const MAX_BUFFER = 64 * 1024 * 1024;
const PLIST_BUDDY = "/usr/libexec/PlistBuddy";
const INFO_PLIST_REL = "Contents/Info.plist";
const UNPACKED_SUFFIX = ".unpacked";
/** The asar header hash electron-builder writes and the integrity fuse checks. */
const INTEGRITY_KEY = ":ElectronAsarIntegrity:Resources/app.asar:hash";
/** Info.plist key making the probe an accessory (no Dock tile, never activated) from launch. */
export const UI_ELEMENT_KEY = "LSUIElement";
/**
 * Remote access Task 13 (fix round 1, I3): the probe's Info.plist also lists this Bonjour type
 * after the shipped `_aftermath._tcp`, so `remote-packaged` can redirect the packaged advert to a
 * test-only type that macOS still lets the bundle publish (`NSBonjourServices`).
 */
export const BONJOUR_SERVICES_KEY = "NSBonjourServices";
export const PROBE_BONJOUR_TYPE = "_aftermath-e2e-probe._tcp";
/** Bumped whenever the probe's build changes in a way its inputs do not show (3: LSUIElement; 4: the e2e Bonjour type). */
const PROBE_LAYOUT = 4;
/** What the probe's asar adds (probe-only test instrumentation; the shipped app never has them). */
export { PROBE_BOOTSTRAP_SOURCE };
export const PROBE_BOOTSTRAP_NAME = "aftermath-probe-bootstrap.cjs";
export const PROBE_HIDER_NAME = "aftermath-probe-hide-window.cjs";
const BUILDER_CONFIG = join(repoRoot, "apps/desktop/electron-builder.config.mjs");

/** The shipped `.app`'s `asarUnpack` patterns, read from electron-builder's config (one definition), as one glob. */
async function unpackGlob(): Promise<string> {
  const config = (await import(BUILDER_CONFIG)) as { default: { asarUnpack?: string[] } };
  const patterns = config.default.asarUnpack ?? [];
  if (patterns.length === 0) throw new Error("electron-builder.config.mjs has no asarUnpack");
  return patterns.length === 1 ? patterns[0]! : `{${patterns.join(",")}}`;
}
/** Which shipped asar and which instrumentation the probe was built from. */
const PROBE_SOURCE = PROBE_SOURCE_FILE;
const PERMISSION_BITS = 0o777;

/** The signed entitlements plist of `path`, or `null` when it has none. Never reads the owner's keychain. */
function entitlementsOf(path: string): string | null {
  try {
    const out = execFileSync(CODESIGN, ["-d", "--entitlements", "-", "--xml", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: MAX_BUFFER,
    });
    return out.includes("<plist") ? out : null;
  } catch {
    return null;
  }
}

/** Ad-hoc re-sign `path` with the entitlements it had (read before the fuse flip) and the hardened runtime, as the package was. */
function resign(path: string, plist: string | null, scratch: string, name: string): void {
  const args = ["--force", "--sign", AD_HOC, "--options", "runtime"];
  if (plist !== null) {
    const file = join(scratch, `${name}.entitlements.plist`);
    writeFileSync(file, plist);
    args.push("--entitlements", file);
  }
  execFileSync(CODESIGN, [...args, path], { stdio: "ignore" });
}

/** `flipFuses` is async and `ensureProbe` is not: run it in a child that resolves `@electron/fuses` from the repo. */
const FLIP_SCRIPT = `
import { flipFuses, FuseV1Options, FuseVersion } from "@electron/fuses";
await flipFuses(process.argv[1], { version: FuseVersion.V1, [FuseV1Options.EnableNodeCliInspectArguments]: true });
`;

function flipInspectFuse(app: string): void {
  execFileSync(process.execPath, ["--input-type=module", "-e", FLIP_SCRIPT, app], {
    cwd: repoRoot,
    stdio: "ignore",
  });
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** sha256 of the asar header string: Info.plist's `ElectronAsarIntegrity` value. */
export const asarHeaderHash = (asar: string): string => sha256(getRawHeader(asar).headerString);

/** Every file path the asar flags unpacked, sorted. */
const unpackedFiles = (asar: string): string[] =>
  listPackage(asar, { isPack: false })
    .filter((p) => {
      try {
        const st = statFile(asar, p.replace(/^\//, ""), false) as { unpacked?: boolean; files?: unknown };
        return st.unpacked === true && st.files === undefined;
      } catch {
        return false;
      }
    })
    .sort();

type ProbeSource = { layout: number; shippedAsarSha256: string; bootstrapSha256: string; hiderSha256: string };

const probeSource = (shippedAsar: string): ProbeSource => ({
  layout: PROBE_LAYOUT,
  shippedAsarSha256: sha256File(shippedAsar),
  bootstrapSha256: sha256File(PROBE_BOOTSTRAP_SOURCE),
  hiderSha256: sha256File(HIDE_WINDOW_SOURCE),
});

/**
 * Re-packs the probe's asar: the shipped asar's files, plus the bootstrap and the hider, with
 * package.json `main` pointing at the bootstrap (the original kept as `aftermathProbe.main`).
 * Unpacked files stay unpacked, with their modes; then Info.plist's integrity hash is updated.
 */
function repackWithBootstrap(shippedAsar: string, probePath: string, scratch: string): void {
  const probeAsar = join(probePath, ASAR_REL);
  const tree = join(scratch, "app");
  extractAll(shippedAsar, tree);
  // extractAll drops the exec bit: give every unpacked file its shipped mode before packing (the
  // header's `executable` flag and the unpacked copy both come from the tree).
  for (const rel of unpackedFiles(shippedAsar)) {
    chmodSync(join(tree, rel), statSync(join(shippedAsar + UNPACKED_SUFFIX, rel)).mode & PERMISSION_BITS);
  }
  copyFileSync(PROBE_BOOTSTRAP_SOURCE, join(tree, PROBE_BOOTSTRAP_NAME));
  copyFileSync(HIDE_WINDOW_SOURCE, join(tree, PROBE_HIDER_NAME));
  const manifestPath = join(tree, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.aftermathProbe = { main: manifest.main };
  manifest.main = PROBE_BOOTSTRAP_NAME;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  rmSync(probeAsar, { force: true });
  rmSync(probeAsar + UNPACKED_SUFFIX, { recursive: true, force: true });
}

/**
 * Builds (or reuses) the probe: the shipped `.app` with exactly three changes, all test
 * instrumentation (owner rulings, Task 6):
 * 1. the `EnableNodeCliInspectArguments` fuse on, so Playwright can attach;
 * 2. a probe-only entry: the asar's package.json `main` is `probe-bootstrap.cjs`, which loads
 *    `hide-window.cjs` and then the real main (a packaged app ignores `-r`, so this is how the
 *    harness hides its windows). The asar is re-packed with those two files added and Info.plist's
 *    `ElectronAsarIntegrity` hash updated, so the integrity fuse still holds;
 * 3. `LSUIElement = true` in Info.plist: the probe is an accessory app from the moment it launches,
 *    so no Dock tile can flash before any JavaScript runs (the hider's activation policy comes too
 *    late for that; the hiding proof's LaunchServices sampling caught such a flash).
 * 4. `NSBonjourServices` gains `PROBE_BONJOUR_TYPE` after the shipped type (remote access Task 13):
 *    the packaged remote test advertises that test-only type, never the shipped one.
 * Info.plist therefore differs from the shipped one in exactly `ElectronAsarIntegrity`,
 * `LSUIElement` and the appended Bonjour type (codesign-and-fuses checks that). Every shipped file is byte-identical inside the probe's asar. Reused only when built from the
 * same shipped asar and the same bootstrap and hider. Returns the probe's path.
 */
export async function ensureProbe(appPath: string = APP_PATH, probePath: string = PROBE_APP): Promise<string> {
  const shipped = join(appPath, ASAR_REL);
  if (!existsSync(shipped)) throw new Error(`no packaged app at ${appPath}: run vp run package`);
  const want = probeSource(shipped);
  const probeAsar = join(probePath, ASAR_REL);
  try {
    const have = JSON.parse(readFileSync(PROBE_SOURCE, "utf8")) as ProbeSource;
    if (existsSync(probeAsar) && JSON.stringify(have) === JSON.stringify(want)) return probePath;
  } catch {
    // no record: build
  }

  rmSync(PROBE_SOURCE, { force: true });
  // A rebuilt probe must be proven again, even when its asar comes out byte-identical.
  rmSync(PROBE_HIDING_PROOF, { force: true });
  rmSync(probePath, { recursive: true, force: true });
  mkdirSync(dirname(probePath), { recursive: true });
  execFileSync(DITTO, [appPath, probePath], { stdio: "ignore" });
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-probe-"));
  try {
    // Entitlements are read from the freshly copied (still signed) bundle, before any change.
    const frameworkPath = join(probePath, FRAMEWORK_REL);
    const frameworkPlist = entitlementsOf(frameworkPath);
    const appPlist = entitlementsOf(probePath);

    repackWithBootstrap(shipped, probePath, scratch);
    await createPackageWithOptions(join(scratch, "app"), probeAsar, { unpack: await unpackGlob() });
    const wantUnpacked = unpackedFiles(shipped);
    const gotUnpacked = unpackedFiles(probeAsar);
    if (JSON.stringify(gotUnpacked) !== JSON.stringify(wantUnpacked)) {
      throw new Error(`probe asar unpacks ${gotUnpacked.length} files, the shipped one ${wantUnpacked.length}`);
    }
    for (const rel of wantUnpacked) {
      const from = statSync(join(shipped + UNPACKED_SUFFIX, rel)).mode & PERMISSION_BITS;
      const to = statSync(join(probeAsar + UNPACKED_SUFFIX, rel)).mode & PERMISSION_BITS;
      if (from !== to) throw new Error(`probe unpacked ${rel} has mode 0o${to.toString(8)}, shipped 0o${from.toString(8)}`);
    }
    execFileSync(PLIST_BUDDY, ["-c", `Set ${INTEGRITY_KEY} ${asarHeaderHash(probeAsar)}`, join(probePath, INFO_PLIST_REL)], {
      stdio: "ignore",
    });
    // No Dock tile from the very first moment of the launch (before any JavaScript).
    execFileSync(PLIST_BUDDY, ["-c", `Add :${UI_ELEMENT_KEY} bool true`, join(probePath, INFO_PLIST_REL)], { stdio: "ignore" });
    // A test-only Bonjour type beside the shipped one (remote-packaged advertises it, never the shipped type).
    execFileSync(PLIST_BUDDY, ["-c", `Add :${BONJOUR_SERVICES_KEY}: string ${PROBE_BONJOUR_TYPE}`, join(probePath, INFO_PLIST_REL)], { stdio: "ignore" });

    flipInspectFuse(probePath);
    // The flip rewrote the framework's binary: sign it again, then the bundle that seals it
    // (Info.plist and the re-packed asar included).
    resign(frameworkPath, frameworkPlist, scratch, "framework");
    resign(probePath, appPlist, scratch, "app");
    execFileSync(CODESIGN, ["--verify", "--deep", "--strict", probePath], { stdio: "ignore" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(PROBE_SOURCE, JSON.stringify(want, null, 2) + "\n");
  return probePath;
}
