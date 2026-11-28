import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { APP_PATH, ASAR_REL, PROBE_APP, repoRoot, sha256File } from "./target";

const FRAMEWORK_REL = "Contents/Frameworks/Electron Framework.framework";
const CODESIGN = "/usr/bin/codesign";
const DITTO = "/usr/bin/ditto";
const AD_HOC = "-";
const MAX_BUFFER = 64 * 1024 * 1024;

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

/**
 * Builds (or reuses) the probe: the shipped `.app` with exactly one change, the
 * `EnableNodeCliInspectArguments` fuse on, so Playwright can attach. Everything else, the asar
 * included, is byte-identical. Returns the probe's path.
 */
export function ensureProbe(appPath: string = APP_PATH, probePath: string = PROBE_APP): string {
  const shipped = join(appPath, ASAR_REL);
  if (!existsSync(shipped)) throw new Error(`no packaged app at ${appPath}: run vp run package`);
  const shippedSha = sha256File(shipped);
  const probeAsar = join(probePath, ASAR_REL);
  if (existsSync(probeAsar) && sha256File(probeAsar) === shippedSha) return probePath;

  rmSync(probePath, { recursive: true, force: true });
  mkdirSync(dirname(probePath), { recursive: true });
  execFileSync(DITTO, [appPath, probePath], { stdio: "ignore" });
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-probe-"));
  try {
    // Entitlements are read from the freshly copied (still signed) bundle, before any change.
    const frameworkPath = join(probePath, FRAMEWORK_REL);
    const frameworkPlist = entitlementsOf(frameworkPath);
    const appPlist = entitlementsOf(probePath);
    flipInspectFuse(probePath);
    // The flip rewrote the framework's binary: sign it again, then the bundle that seals it.
    resign(frameworkPath, frameworkPlist, scratch, "framework");
    resign(probePath, appPlist, scratch, "app");
    execFileSync(CODESIGN, ["--verify", "--strict", probePath], { stdio: "ignore" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (sha256File(probeAsar) !== shippedSha) throw new Error("probe asar differs from the shipped asar");
  return probePath;
}
