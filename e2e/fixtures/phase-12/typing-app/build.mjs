// Phase 12, Task 4 (fix round 3): builds the E2E typing app from this directory's source with the
// SDK's command-line tools only (aapt2, javac against android.jar, d8, zipalign, apksigner) and a
// throwaway test key made with keytool. Nothing is installed globally; nothing leaves the build dir.
//
//   node e2e/fixtures/phase-12/typing-app/build.mjs [outDir]   → prints the APK's path
//
// `buildTypingApk()` caches by the source's hash in the temp dir, so a spec builds it once (a few
// seconds) and reuses it afterwards.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), "Library/Android/sdk");
/** The newest installed build-tools and platform (any recent ones build this app). */
const newest = (dir) => readdirSync(dir).filter((d) => !d.startsWith(".")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
export const PACKAGE = "io.aftermath.e2e.typing";
export const ACTIVITY = `${PACKAGE}/.TypingActivity`;
/** Task 5: the flip activity (the device perf tests' latency and frame-rate target). */
export const FLIP_ACTIVITY = `${PACKAGE}/.FlipActivity`;
const KEY_PASS = "aftermath-e2e";
const BUILD_MS = 180_000;

const run = (file, args, cwd) => execFileSync(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: BUILD_MS });

const sources = () => {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".java") || p.endsWith(".xml")) out.push(p);
    }
  };
  walk(here);
  return out.sort();
};

/** Builds into `outDir`; returns the signed APK's path. */
export function buildTypingApkInto(outDir) {
  const tools = join(SDK, "build-tools", newest(join(SDK, "build-tools")));
  const androidJar = join(SDK, "platforms", newest(join(SDK, "platforms")), "android.jar");
  rmSync(outDir, { recursive: true, force: true });
  const classes = join(outDir, "classes");
  const dex = join(outDir, "dex");
  mkdirSync(classes, { recursive: true });
  mkdirSync(dex, { recursive: true });
  const unsigned = join(outDir, "unsigned.apk");
  const aligned = join(outDir, "aligned.apk");
  const apk = join(outDir, "aftermath-typing.apk");
  const keystore = join(outDir, "test.keystore");
  run(join(tools, "aapt2"), ["link", "-o", unsigned, "--manifest", join(here, "AndroidManifest.xml"), "-I", androidJar]);
  const java = sources().filter((p) => p.endsWith(".java"));
  run("/usr/bin/javac", ["--release", "8", "-nowarn", "-classpath", androidJar, "-d", classes, ...java]);
  const classFiles = [];
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".class")) classFiles.push(p);
    }
  };
  walk(classes);
  run(join(tools, "d8"), ["--min-api", "26", "--lib", androidJar, "--output", dex, ...classFiles]);
  // classes.dex goes in at the archive's root.
  run("/usr/bin/zip", ["-qj", unsigned, join(dex, "classes.dex")]);
  run(join(tools, "zipalign"), ["-f", "4", unsigned, aligned]);
  run("/usr/bin/keytool", ["-genkeypair", "-keystore", keystore, "-storepass", KEY_PASS, "-keypass", KEY_PASS, "-alias", "e2e", "-keyalg", "RSA", "-keysize", "2048", "-validity", "3650", "-dname", "CN=Aftermath E2E"]);
  run(join(tools, "apksigner"), ["sign", "--ks", keystore, "--ks-pass", `pass:${KEY_PASS}`, "--out", apk, aligned]);
  return apk;
}

/** The APK for this source, built once per source hash under the temp dir. */
export function buildTypingApk() {
  const hash = createHash("sha256");
  for (const p of sources()) hash.update(relative(here, p)).update(readFileSync(p));
  const outDir = join(tmpdir(), `aftermath-typing-apk-${hash.digest("hex").slice(0, 16)}`);
  const apk = join(outDir, "aftermath-typing.apk");
  return existsSync(apk) ? apk : buildTypingApkInto(outDir);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(process.argv[2] ? buildTypingApkInto(process.argv[2]) : buildTypingApk());
}
