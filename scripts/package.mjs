// Builds the local macOS `.app` (plan phase 8, Task 2; rulings 1, 3, 4 and 12).
//
// Usage: node scripts/package.mjs [--skip-build]
//
//   1. `vp run build` and record the build stamp (input + dist content hashes) unless
//      --skip-build; then refuse any dist that is not the stamped output of the current inputs.
//      --skip-build is valid only after a package.mjs build (the root scripts build through it).
//   2. Empty STAGE_DIR and copy the payload into it at the monorepo's own paths.
//   3. Write the stage `package.json` with the build stamp (no `dependencies`).
//   4. `pnpm deploy` the server's runtime externals (hoisted, offline) into the stage.
//   5. Fix spawn-helper's exec bit; prove the bundle and the manifest agree. Stage the iOS device
//      helper for `extraResources` and its third-party notices beside the server's.
//   6. electron-builder `build()` with apps/desktop/electron-builder.config.mjs.
//   7. Post-checks; the first failure exits 1.
//
// Exits 0 only after every post-check passes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { serverRuntimeChunks } from "./check-externals.mjs";
import { codesignArg, codesignTimestampArg, LOCAL_IDENTITY_NAME, resolveSigningIdentity, SIGN_IDENTITY_ENV, signatureOf, teamIdentifierOf } from "./signing.mjs";
import { APP_ID, identityMismatches } from "./app-identity.mjs";
import { bundleComputerUse, COMPUTER_USE_APP, COMPUTER_USE_BUNDLE_ID } from "./bundle-computer-use.mjs";
import { APPLE_TEAM_ID_ENV, macSigningFromEnv } from "../apps/desktop/electron-builder.config.mjs";

export const STAGE_DIR = "apps/desktop/.stage";
export const RELEASE_DIR = "apps/desktop/release";
export const APP_PATH = "apps/desktop/release/mac-arm64/Aftermath.app";
export { APP_ID };
export const PRODUCT_NAME = "Aftermath";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_DIR = join(ROOT, "apps/desktop");
const DESKTOP_MANIFEST = join(DESKTOP_DIR, "package.json");
const BUILDER_CONFIG = join(DESKTOP_DIR, "electron-builder.config.mjs");
/** Post-check 8: the built Info.plist, and the contract that names the Bonjour service type. */
const INFO_PLIST = "Contents/Info.plist";
const CONTRACTS_REMOTE = "packages/contracts/src/remote.ts";
const CONTRACT_BONJOUR_TYPE = /export const BONJOUR_SERVICE_TYPE = "([^"]+)";/;
const SERVER_PACKAGE = "@aftermath/server";
const SDK_PLATFORM_PACKAGE = "@anthropic-ai/claude-agent-sdk-darwin-arm64";
const SDK_PLATFORM_PREFIX = "claude-agent-sdk-";
const PTY_PREBUILD = "node-pty/prebuilds/darwin-arm64";
const EXEC_MODE = 0o755;
const PERMISSION_BITS = 0o777;
const CLAUDE_VERSION_TIMEOUT_MS = 10_000;
/** What `pnpm deploy` leaves that is pnpm's bookkeeping, not a runtime package. */
const DEPLOY_STRIP = [".pnpm", ".bin", ".modules.yaml", ".pnpm-workspace-state-v1.json"];
/** Package managers electron-builder must never run (shimmed onto PATH during `build()`). */
const PACKAGE_MANAGERS = ["npm", "npx", "pnpm", "yarn", "bun"];
/**
 * Read-only probes electron-builder 26 always attempts and survives being refused: its
 * workspace-root lookup for a non-pnpm collector runs `npm prefix -w`, and on failure falls
 * back to a package.json walk. The shim refuses it (no npm runs); anything else is fatal.
 */
const REFUSED_PROBES = ["npm prefix -w"];
/** electron-builder's on-disk node-module collector (no package manager process). */
const BUILDER_COLLECTOR = "traversal";
/** The only top-level entries app.asar may hold, and the only node_modules it may hold. */
const ASAR_TOP_LEVEL = ["/apps", "/package.json", "/packages"];
const ASAR_NODE_MODULES = "/packages/server/node_modules/";
/** Inputs shared by every build: the root vite config, the base tsconfig, the resolved versions. */
const ROOT_INPUTS = ["vite.config.ts", "tsconfig.base.json", "pnpm-lock.yaml"];
/** A built package: sources, vite config, manifest (versions, the desktop's baked-in version), tsconfig. */
const builtPackage = (dir) => [`${dir}/src`, `${dir}/vite.config.ts`, `${dir}/package.json`, `${dir}/tsconfig.json`];
/** A bundled library (no build of its own): everything above but a vite config. */
const bundledLibrary = (dir) => [`${dir}/src`, `${dir}/package.json`, `${dir}/tsconfig.json`];
/**
 * Each dist and every input it is built from. Every listed path must exist. The build stamp
 * records a content hash of these inputs and of the dist itself; `--skip-build` recomputes both.
 * electron-builder.config.mjs is not here: it shapes the .app, not a dist, and is read every run.
 */
const DIST_INPUTS = {
  desktop: {
    dist: "apps/desktop/dist",
    inputs: [...ROOT_INPUTS, ...builtPackage("apps/desktop"), "apps/desktop/assets", ...bundledLibrary("packages/contracts")],
  },
  web: {
    dist: "apps/web/dist",
    inputs: [...ROOT_INPUTS, ...builtPackage("apps/web"), "apps/web/index.html", "apps/web/guest.html", "apps/web/vite.guest.config.ts", ...bundledLibrary("packages/contracts")],
  },
  // Device panel Task 5: the iOS device helper, built by the root `build:device-helper` script
  // (swift, release, arm64). Only the one binary is its dist (`files`): SwiftPM's build dir holds
  // intermediates that change on every build.
  deviceHelper: {
    dist: "apps/device-helper/.build/release",
    files: ["aftermath-device-helper"],
    inputs: ["package.json", "apps/device-helper/Package.swift", "apps/device-helper/Package.resolved", "apps/device-helper/Sources"],
  },
  server: {
    dist: "packages/server/dist",
    inputs: [
      ...ROOT_INPUTS,
      ...builtPackage("packages/server"),
      ...bundledLibrary("packages/contracts"),
      ...bundledLibrary("packages/agent-claude"),
      ...bundledLibrary("packages/agent-scripted"),
    ],
  },
};
/** Where the build stamp lives: outside every dist (web/dist ships whole) and git-ignored. */
const BUILD_STAMP = "node_modules/.cache/aftermath/dist-build-stamp.json";
/** File names that never affect a build (Finder metadata). */
const IGNORED_INPUT_NAMES = new Set([".DS_Store"]);
// The server chunks the app ships are defined once, in check-externals.mjs (A-I1).
export { serverRuntimeChunks };
/**
 * Paths whose changes never make a build "dirty": run artifacts and the agents' ledgers. The one
 * definition, shared by the build stamp, the E2E stale guard and the E2E index.
 */
export const DIRTY_EXCLUDES = ["e2e/artifacts", "e2e/test-results", ".superpowers"];
/** Mach-O: 64-bit little-endian magic and the arm64 CPU type; fat (universal) magic. */
const MH_MAGIC_64_LE = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const FAT_MAGIC_BE = 0xcafebabe;
/** electron-builder `electronFuses` keys → `@electron/fuses` `FuseV1Options` names. */
const FUSE_NAMES = {
  runAsNode: "RunAsNode",
  enableCookieEncryption: "EnableCookieEncryption",
  enableNodeOptionsEnvironmentVariable: "EnableNodeOptionsEnvironmentVariable",
  enableNodeCliInspectArguments: "EnableNodeCliInspectArguments",
  enableEmbeddedAsarIntegrityValidation: "EnableEmbeddedAsarIntegrityValidation",
  onlyLoadAppFromAsar: "OnlyLoadAppFromAsar",
  loadBrowserProcessSpecificV8Snapshot: "LoadBrowserProcessSpecificV8Snapshot",
  grantFileProtocolExtraPrivileges: "GrantFileProtocolExtraPrivileges",
  wasmTrapHandlers: "WasmTrapHandlers",
};
export const ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-library-validation",
  // Dictation: the composer's microphone (the renderer captures it; the helper only transcribes).
  "com.apple.security.device.audio-input",
];
/**
 * Task 5 review I1: the iOS device helper's own entitlements: none. It does no JIT and maps no
 * writable-executable memory (the app's first two keys are V8's), and the Xcode frameworks it
 * dlopens are Apple-signed, which library validation admits without `disable-library-validation`
 * (measured: `--probe` and a packaged stream, `sim-set-packaged-ios`, with none). It is signed here,
 * before electron-builder runs, which then leaves it alone (`signIgnore`) and seals it as a resource.
 */
export const DEVICE_HELPER_ENTITLEMENTS = [];
/** asar entries that must ship, and patterns that must never ship. */
const ASAR_REQUIRED = [
  "/package.json",
  "/apps/desktop/dist/main.js",
  "/apps/desktop/dist/preload.cjs",
  "/apps/web/dist/index.html",
  "/apps/web/dist/guest/guest.html",
  "/packages/server/dist/main.js",
  "/packages/server/package.json",
];
const ASAR_FORBIDDEN = [
  { what: "standalone.js", test: (p) => p === "/packages/server/dist/standalone.js" },
  { what: "a source map", test: (p) => p.endsWith(".map") },
  { what: "e2e/", test: (p) => p.includes("/e2e/") },
  { what: ".env", test: (p) => /\/\.env($|\.)/.test(p) },
  { what: "a .ts source", test: (p) => /\.[cm]?ts$/.test(p) },
  { what: "test-results", test: (p) => p.includes("/test-results") },
  { what: "a pnpm lockfile/workspace file", test: (p) => /\/pnpm-(lock|workspace)\.yaml$/.test(p) },
];
/** Unpacked files that must exist; `exec` ones must be mode 0755. */
/** Device panel Task 5: the iOS device helper, shipped in Contents/Resources (electron-builder `extraResources`). */
export const DEVICE_HELPER = "aftermath-device-helper";
const DEVICE_HELPER_BUILD = `apps/device-helper/.build/release/${DEVICE_HELPER}`;
const DEVICE_HELPER_NOTICES = "apps/device-helper/THIRD_PARTY_NOTICES.md";
/** Where the helper's notices ship: beside the server's (inside app.asar). */
export const DEVICE_HELPER_NOTICES_ASAR = `/packages/server/dist/licenses/${DEVICE_HELPER}/THIRD_PARTY_NOTICES.md`;
/** The helper's `--probe` answers within this (it only `dlopen`s Xcode's frameworks). */
const HELPER_PROBE_TIMEOUT_MS = 15_000;
const UNPACKED = [
  { path: `packages/server/node_modules/${PTY_PREBUILD}/spawn-helper`, exec: true },
  { path: `packages/server/node_modules/${PTY_PREBUILD}/pty.node`, exec: false },
  { path: `packages/server/node_modules/${SDK_PLATFORM_PACKAGE}/claude`, exec: true },
];

const abs = (repoPath) => join(ROOT, repoPath);
const log = (line) => console.log(`[package] ${line}`);
class PackageError extends Error {}
const fail = (message) => {
  throw new PackageError(message);
};
const ok = (step, detail) => log(`ok   ${step}: ${detail}`);

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit", ...options });
  if (result.error) fail(`${command} ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited ${result.status ?? result.signal}`);
  return result;
};
const capture = (command, args, options = {}) =>
  spawnSync(command, args, { cwd: ROOT, encoding: "utf8", ...options });

const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Every regular file below `dir`, as sorted `/`-separated relative paths. */
const listFiles = (dir) => {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
};

/**
 * sha256 over a file tree: for each file in sorted relative-path order, the bytes
 * `<path>\0<byteLength>\0<contents>`. Used for `web` (all of apps/web/dist) and `server`
 * (the copied main.js and boot-*.js chunks).
 */
export const hashTree = (dir, files = listFiles(dir)) => {
  const hash = createHash("sha256");
  for (const file of [...files].sort()) {
    const contents = readFileSync(join(dir, file));
    hash.update(`${file}\0${contents.length}\0`);
    hash.update(contents);
  }
  return hash.digest("hex");
};

const vpBinary = () => {
  const probe = spawnSync("vp", ["--version"], { stdio: "ignore" });
  return probe.error ? join(homedir(), ".local/share/vite-plus/bin/vp") : "vp";
};

/** Root-relative files an input list names; a listed path that does not exist is an error. */
const expandInputs = (inputs) => {
  const files = [];
  for (const input of inputs) {
    const full = abs(input);
    if (!existsSync(full)) fail(`build input ${input} does not exist (DIST_INPUTS is out of date)`);
    if (statSync(full).isDirectory()) {
      for (const file of listFiles(full)) {
        if (!IGNORED_INPUT_NAMES.has(file.split("/").pop())) files.push(`${input}/${file}`);
      }
    } else {
      files.push(input);
    }
  }
  return [...new Set(files)].sort();
};

/** Content hashes of every dist's inputs (sorted root-relative paths + bytes, via hashTree). */
const hashInputs = () =>
  Object.fromEntries(Object.entries(DIST_INPUTS).map(([name, { inputs }]) => [name, hashTree(ROOT, expandInputs(inputs))]));

/** Content hashes of every dist dir. */
const hashDists = () =>
  Object.fromEntries(
    Object.entries(DIST_INPUTS).map(([name, { dist, files }]) => {
      if (!existsSync(abs(dist))) fail(`${dist} is missing: run the build`);
      for (const file of files ?? []) if (!existsSync(join(abs(dist), file))) fail(`${dist}/${file} is missing: run the build`);
      return [name, hashTree(abs(dist), files)];
    }),
  );

/**
 * After a build package.mjs ran itself: records what it consumed (input hashes taken before
 * the build) and what it produced. Refuses inputs that changed while the build ran.
 */
const writeBuildStamp = (inputsBefore) => {
  const inputsAfter = hashInputs();
  for (const name of Object.keys(DIST_INPUTS)) {
    if (inputsAfter[name] !== inputsBefore[name]) fail(`${name} inputs changed while the build ran: rebuild`);
  }
  const stampPath = abs(BUILD_STAMP);
  mkdirSync(dirname(stampPath), { recursive: true });
  writeFileSync(stampPath, `${JSON.stringify({ inputs: inputsBefore, dist: hashDists() }, null, 2)}\n`);
};

/**
 * Refuses a payload whose dist is not exactly what package.mjs's last build produced from the
 * inputs as they are now: an edited, added or deleted input, or a dist rebuilt or copied by
 * anything else, fails. Content hashes, so mtimes (cp -p, tar, touch) do not matter.
 */
export const checkDistFresh = () => {
  const stampPath = abs(BUILD_STAMP);
  if (!existsSync(stampPath)) fail(`no build stamp at ${BUILD_STAMP}: run without --skip-build`);
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const inputs = hashInputs();
  const dists = hashDists();
  for (const [name, { dist }] of Object.entries(DIST_INPUTS)) {
    if (stamp.inputs?.[name] !== inputs[name]) fail(`${name} inputs changed since ${dist} was built: stale dist, rebuild`);
    if (stamp.dist?.[name] !== dists[name]) fail(`${dist} is not the output of the last package build: rebuild`);
  }
  ok("fresh dist", Object.entries(DIST_INPUTS).map(([n, { dist }]) => `${dist} (${n} inputs ${inputs[n].slice(0, 12)})`).join(", "));
};

/** The one definition of a dirty work tree: any change outside `DIRTY_EXCLUDES`. */
export const worktreeDirty = () => {
  const status = capture("git", ["status", "--porcelain", "--", ".", ...DIRTY_EXCLUDES.map((p) => `:!${p}`)]);
  if (status.status !== 0) fail(`git status --porcelain: ${status.stderr}`);
  return status.stdout.trim().length > 0;
};

const gitStamp = () => {
  const head = capture("git", ["rev-parse", "HEAD"]);
  if (head.status !== 0) fail(`git rev-parse HEAD: ${head.stderr}`);
  return { commit: head.stdout.trim(), dirty: worktreeDirty() };
};

const stagePayload = (stage) => {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const desktopDist = join(stage, "apps/desktop/dist");
  mkdirSync(desktopDist, { recursive: true });
  for (const file of ["main.js", "preload.cjs"]) cpSync(abs(`apps/desktop/dist/${file}`), join(desktopDist, file));

  cpSync(abs("apps/web/dist"), join(stage, "apps/web/dist"), { recursive: true });

  const serverDist = join(stage, "packages/server/dist");
  mkdirSync(serverDist, { recursive: true });
  let chunks;
  try {
    chunks = serverRuntimeChunks(abs("packages/server/dist"));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (!chunks.includes("main.js") || chunks.length < 2) fail(`server dist has no main.js + boot chunk: ${chunks}`);
  for (const chunk of chunks) {
    mkdirSync(dirname(join(serverDist, chunk)), { recursive: true });
    cpSync(abs(`packages/server/dist/${chunk}`), join(serverDist, chunk));
  }
  // Licences of code the server bundle inlines (the device panel's vendored
  // emulator_controller.proto, Apache-2.0): the bundle's own build emits them here, and they ship.
  const serverLicenses = abs("packages/server/dist/licenses");
  if (!existsSync(serverLicenses)) fail("server dist has no licenses/ (the server build emits the inlined code's licences)");
  cpSync(serverLicenses, join(serverDist, "licenses"), { recursive: true });
  // The device helper's notices (code ported from MIT projects) ship with the others.
  if (!existsSync(abs(DEVICE_HELPER_NOTICES))) fail(`${DEVICE_HELPER_NOTICES} is missing`);
  const noticesTo = join(stage, DEVICE_HELPER_NOTICES_ASAR.slice(1));
  mkdirSync(dirname(noticesTo), { recursive: true });
  cpSync(abs(DEVICE_HELPER_NOTICES), noticesTo);

  for (const file of listFiles(stage)) {
    if (file.endsWith(".map")) fail(`a source map was staged: ${file}`);
  }
  ok("stage payload", `desktop main.js+preload.cjs, web dist (${listFiles(join(stage, "apps/web/dist")).length} files), server ${chunks.join("+")}`);
  return chunks;
};

/**
 * The iOS device helper into the builder's extra-resources dir (inside the stage, kept out of the
 * asar by the config's `files`), mode 0755, signed ad hoc with the hardened runtime and its own
 * entitlements (`DEVICE_HELPER_ENTITLEMENTS`: none). electron-builder copies it to
 * Contents/Resources without signing it again (`signIgnore`). Returns the staged binary's path.
 */
const stageDeviceHelper = async (signing) => {
  const { EXTRA_RESOURCES_DIR, DEVICE_HELPER_NAME } = await import(pathToFileURL(BUILDER_CONFIG).href);
  if (DEVICE_HELPER_NAME !== DEVICE_HELPER) fail(`electron-builder config ships ${DEVICE_HELPER_NAME}, expected ${DEVICE_HELPER}`);
  if (EXTRA_RESOURCES_DIR !== join(abs(STAGE_DIR), "extra-resources")) fail(`electron-builder config's extra resources are at ${EXTRA_RESOURCES_DIR}`);
  const from = abs(DEVICE_HELPER_BUILD);
  if (!existsSync(from)) fail(`${DEVICE_HELPER_BUILD} is missing (the root build's build:device-helper step builds it)`);
  if (!isArm64MachO(from)) fail(`${DEVICE_HELPER_BUILD} is not an arm64 Mach-O binary`);
  mkdirSync(EXTRA_RESOURCES_DIR, { recursive: true });
  const to = join(EXTRA_RESOURCES_DIR, DEVICE_HELPER);
  cpSync(from, to);
  chmodSync(to, EXEC_MODE);
  if (DEVICE_HELPER_ENTITLEMENTS.length > 0) fail("the helper's entitlements need a plist (none are expected)");
  run("codesign", ["--force", "--sign", codesignArg(signing), "--options", "runtime", codesignTimestampArg(signing), to]);
  ok("stage device helper", `${DEVICE_HELPER_BUILD} → ${relative(ROOT, to)} (0755, arm64), notices → app.asar${DEVICE_HELPER_NOTICES_ASAR}`);
  return to;
};

/**
 * Computer use (owner decision 2026-12-12): "Aftermath Computer Use.app" into the extra-resources dir,
 * signed with the app's identity under its own identifier (co.getaftermath.computer-use) and the
 * hardened runtime, no entitlements. macOS grants Screen Recording and Accessibility to it, never to
 * Aftermath. electron-builder leaves it alone (`signIgnore`).
 */
const stageComputerUse = async (signing) => {
  const { EXTRA_RESOURCES_DIR, COMPUTER_USE_APP_NAME } = await import(pathToFileURL(BUILDER_CONFIG).href);
  if (COMPUTER_USE_APP_NAME !== COMPUTER_USE_APP) fail(`electron-builder config ships ${COMPUTER_USE_APP_NAME}, expected ${COMPUTER_USE_APP}`);
  mkdirSync(EXTRA_RESOURCES_DIR, { recursive: true });
  const built = bundleComputerUse();
  const to = join(EXTRA_RESOURCES_DIR, COMPUTER_USE_APP);
  rmSync(to, { recursive: true, force: true });
  cpSync(built, to, { recursive: true });
  run("codesign", ["--force", "--sign", codesignArg(signing), "--identifier", COMPUTER_USE_BUNDLE_ID, "--options", "runtime", codesignTimestampArg(signing), to]);
  ok("stage computer use", `${relative(ROOT, built)} → ${relative(ROOT, to)} (${COMPUTER_USE_BUNDLE_ID})`);
  return to;
};

const writeStageManifest = (stage, chunks, helper) => {
  const { version } = JSON.parse(readFileSync(DESKTOP_MANIFEST, "utf8"));
  const aftermathBuild = {
    ...gitStamp(),
    builtAt: new Date().toISOString(),
    distSha256: {
      main: sha256File(join(stage, "apps/desktop/dist/main.js")),
      preload: sha256File(join(stage, "apps/desktop/dist/preload.cjs")),
      server: hashTree(join(stage, "packages/server/dist"), chunks),
      web: hashTree(join(stage, "apps/web/dist")),
      // The workspace build's bytes (the E2E stale guard compares the same file), not the signed copy.
      deviceHelper: sha256File(abs(DEVICE_HELPER_BUILD)),
    },
  };
  const manifest = {
    name: "aftermath",
    productName: PRODUCT_NAME,
    version,
    type: "module",
    main: "apps/desktop/dist/main.js",
    aftermathBuild,
  };
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  ok("stage manifest", `version ${version}, commit ${aftermathBuild.commit}${aftermathBuild.dirty ? " (dirty)" : ""}`);
  return aftermathBuild;
};

const readMagic = (file) => {
  const buffer = readFileSync(file).subarray(0, 8);
  return { magic: buffer.readUInt32LE(0), magicBE: buffer.readUInt32BE(0), cpu: buffer.readUInt32LE(4) };
};
const isArm64MachO = (file) => {
  const { magic, magicBE, cpu } = readMagic(file);
  if (magic === MH_MAGIC_64_LE) return cpu === CPU_TYPE_ARM64;
  if (magicBE === FAT_MAGIC_BE) {
    const lipo = capture("lipo", ["-archs", file]);
    return lipo.status === 0 && lipo.stdout.split(/\s+/).includes("arm64");
  }
  return false;
};

const deployExternals = (stage) => {
  const deployDir = join(tmpdir(), `aftermath-deploy-${process.pid}`);
  rmSync(deployDir, { recursive: true, force: true });
  try {
    run("pnpm", [
      "--filter",
      SERVER_PACKAGE,
      "deploy",
      "--prod",
      "--offline",
      "--trust-lockfile",
      "--config.node-linker=hoisted",
      deployDir,
    ]);
    const deployed = join(deployDir, "node_modules");
    for (const name of DEPLOY_STRIP) rmSync(join(deployed, name), { recursive: true, force: true });
    const serverStage = join(stage, "packages/server");
    cpSync(join(deployDir, "package.json"), join(serverStage, "package.json"));
    cpSync(deployed, join(serverStage, "node_modules"), { recursive: true, verbatimSymlinks: true });
  } finally {
    rmSync(deployDir, { recursive: true, force: true });
  }

  // A deploy is only usable as real directories of this platform's binaries.
  for (const leftover of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    for (const dir of [stage, join(stage, "packages/server")]) rmSync(join(dir, leftover), { force: true });
  }
  const nodeModules = join(stage, "packages/server/node_modules");
  const links = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) links.push(relative(stage, full));
      else if (stat.isDirectory()) walk(full);
    }
  };
  walk(nodeModules);
  if (links.length > 0) fail(`the deploy left symlinks: ${links.slice(0, 5).join(", ")}`);

  const scope = join(nodeModules, "@anthropic-ai");
  const platforms = existsSync(scope) ? readdirSync(scope).filter((n) => n.startsWith(SDK_PLATFORM_PREFIX)) : [];
  if (platforms.length !== 1 || `@anthropic-ai/${platforms[0]}` !== SDK_PLATFORM_PACKAGE) {
    fail(`expected exactly ${SDK_PLATFORM_PACKAGE}, found ${platforms.join(", ") || "none"}`);
  }
  for (const binary of [`${SDK_PLATFORM_PACKAGE}/claude`, `${PTY_PREBUILD}/pty.node`, `${PTY_PREBUILD}/spawn-helper`]) {
    const file = join(nodeModules, binary);
    if (!existsSync(file)) fail(`missing ${binary} in the deploy`);
    if (!isArm64MachO(file)) fail(`${binary} is not an arm64 Mach-O binary`);
  }
  ok("deploy", `${readdirSync(nodeModules).length} top-level entries, no symlinks, one SDK platform package (${SDK_PLATFORM_PACKAGE}), arm64 binaries`);
};

/** Puts failing package-manager shims first on PATH; returns the log they write to. */
const shimPackageManagers = () => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-pm-shim-"));
  const trace = join(dir, "invocations.log");
  writeFileSync(trace, "");
  for (const name of PACKAGE_MANAGERS) {
    const shim = join(dir, name);
    writeFileSync(shim, `#!/bin/sh\necho "${name} $*" >> "${trace}"\nexit 1\n`);
    chmodSync(shim, EXEC_MODE);
  }
  return { dir, trace };
};

const runBuilder = async (signing) => {
  const builderPath = createRequire(DESKTOP_MANIFEST).resolve("electron-builder");
  const { build, Platform, Arch } = createRequire(DESKTOP_MANIFEST)(builderPath);
  const configModule = await import(pathToFileURL(BUILDER_CONFIG).href);
  const config = { ...configModule.default };
  // The signing identity (`signing.mjs`): ad hoc keeps the config's `-`; a certificate replaces it.
  if (signing.kind === "identity") {
    config.mac = { ...config.mac, identity: signing.builderIdentity, ...(signing.timestamp === undefined ? {} : { timestamp: signing.timestamp }) };
  }
  if (config.appId !== APP_ID || config.productName !== PRODUCT_NAME) {
    fail(`electron-builder config names ${config.appId}/${config.productName}, expected ${APP_ID}/${PRODUCT_NAME}`);
  }
  const identity = identityMismatches(ROOT);
  if (identity.length > 0) fail(`the app's ids disagree with scripts/app-identity.mjs: ${identity.join("; ")}`);
  if (configModule.STAGE_DIR !== abs(STAGE_DIR)) fail(`electron-builder config stages ${configModule.STAGE_DIR}`);

  const shims = shimPackageManagers();
  const savedPath = process.env.PATH;
  const savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (/^npm_/i.test(key)) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
  process.env.PATH = `${shims.dir}:${savedPath}`;
  // electron-builder picks its node-module collector from this variable when no lockfile is
  // found; "traversal" reads node_modules from disk instead of running `npm list`. The stage
  // root declares no dependencies, so it collects nothing, and the `files` pattern ships the
  // staged server node_modules.
  process.env.npm_config_user_agent = BUILDER_COLLECTOR;
  try {
    await build({
      // The stage itself: electron-builder also collects node modules from `projectDir`.
      projectDir: abs(STAGE_DIR),
      config,
      targets: Platform.MAC.createTarget("dir", Arch.arm64),
      publish: "never",
    });
  } finally {
    process.env.PATH = savedPath;
    delete process.env.npm_config_user_agent;
    Object.assign(process.env, savedEnv);
  }
  const attempts = readFileSync(shims.trace, "utf8").split("\n").filter((line) => line.length > 0);
  rmSync(shims.dir, { recursive: true, force: true });
  const unexpected = attempts.filter((line) => !REFUSED_PROBES.includes(line));
  if (unexpected.length > 0) fail(`electron-builder tried to run a package manager: ${unexpected.join("; ")}`);
  ok(
    "electron-builder",
    `${APP_PATH} built from the installed Electron dist; no package manager ran` +
      (attempts.length > 0 ? ` (refused by the shim: ${attempts.join("; ")})` : ""),
  );
  return { ...configModule.ELECTRON_FUSES, ...configModule.ELECTRON_DEFAULT_FUSES };
};

export const postChecks = async (stamp, expectedFuses) => {
  const appPath = abs(APP_PATH);
  if (!existsSync(appPath)) fail(`${APP_PATH} was not produced`);
  const resources = join(appPath, "Contents/Resources");
  const asarPath = join(resources, "app.asar");
  const unpacked = join(resources, "app.asar.unpacked");

  // 1. Signature: ad hoc or a certificate (`signing.mjs`), hardened runtime, exactly the `ENTITLEMENTS` (V8's three and the microphone).
  const verify = capture("codesign", ["--verify", "--deep", "--strict", appPath]);
  if (verify.status !== 0) fail(`codesign --verify --deep --strict: ${verify.stderr.trim()}`);
  const details = capture("codesign", ["-dvv", appPath]);
  const detailText = `${details.stdout}${details.stderr}`;
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(detailText)?.[1]?.split(",") ?? [];
  const signature = signatureOf(detailText);
  if (signature === undefined) fail("codesign -dv: neither Signature=adhoc nor an Authority");
  if (!flags.includes("runtime")) fail(`codesign -dv: no runtime flag (flags ${flags.join(",")})`);
  const ents = capture("codesign", ["-d", "--entitlements", "-", "--xml", appPath]);
  const entKeys = [...`${ents.stdout}`.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  if (!isDeepStrictEqual(entKeys, [...ENTITLEMENTS].sort())) fail(`entitlements are ${entKeys.join(", ")}`);
  // Release signing: with APPLE_TEAM_ID set, the app is that team's (signing.mjs chose its identity).
  const team = teamIdentifierOf(detailText);
  const { teamId: wantTeam } = macSigningFromEnv(process.env);
  if (wantTeam !== undefined && team !== wantTeam) fail(`codesign -dv: TeamIdentifier ${team ?? "not set"}, ${APPLE_TEAM_ID_ENV}=${wantTeam}`);
  ok("1 codesign", `--verify --deep --strict passes; signed ${signature === "adhoc" ? "ad hoc" : `by ${signature}`}${team === undefined ? "" : ` (team ${team})`}; flags ${flags.join(",")}; entitlements ${entKeys.join(", ")}`);

  // 2. Fuses.
  const fuses = await import(pathToFileURL(createRequire(join(ROOT, "package.json")).resolve("@electron/fuses")).href);
  const wire = await fuses.getCurrentFuseWire(appPath);
  const mismatches = [];
  for (const [key, want] of Object.entries(expectedFuses)) {
    const index = fuses.FuseV1Options[FUSE_NAMES[key]];
    const expected = want ? fuses.FuseState.ENABLE : fuses.FuseState.DISABLE;
    if (wire[index] !== expected) mismatches.push(`${key}=${wire[index]} (want ${expected})`);
  }
  // Every fuse on the wire is named by the table: a new Electron fuse must be decided, not ignored.
  const named = new Set(Object.keys(expectedFuses).map((key) => String(fuses.FuseV1Options[FUSE_NAMES[key]])));
  for (const index of Object.keys(wire)) {
    if (index !== "version" && !named.has(index)) mismatches.push(`${fuses.FuseV1Options[index] ?? index} is not in the table`);
  }
  if (mismatches.length > 0) fail(`fuse wire: ${mismatches.join(", ")}`);
  ok("2 fuses", Object.entries(expectedFuses).map(([k, v]) => `${k}=${v ? "on" : "off"}`).join(" "));

  // 3. asar contents.
  const asar = await import(pathToFileURL(createRequire(join(ROOT, "package.json")).resolve("@electron/asar")).href);
  const entries = asar.listPackage(asarPath, { isPack: false });
  const entrySet = new Set(entries);
  const missing = ASAR_REQUIRED.filter((p) => !entrySet.has(p));
  if (missing.length > 0) fail(`app.asar lacks ${missing.join(", ")}`);
  for (const { what, test } of ASAR_FORBIDDEN) {
    const hit = entries.find(test);
    if (hit !== undefined) fail(`app.asar ships ${what}: ${hit}`);
  }
  const topLevel = [...new Set(entries.map((p) => `/${p.split("/")[1]}`))].sort();
  if (!isDeepStrictEqual(topLevel, ASAR_TOP_LEVEL)) fail(`app.asar top level is ${topLevel.join(", ")}`);
  const strayModules = entries.find((p) => p.includes("/node_modules/") && !p.startsWith(ASAR_NODE_MODULES));
  if (strayModules !== undefined) fail(`app.asar ships node_modules outside the server's: ${strayModules}`);
  if (existsSync(join(resources, "default_app.asar"))) fail("Resources/default_app.asar ships");
  for (const { path } of UNPACKED) {
    const stat = asar.statFile(asarPath, path, false);
    if (!stat.unpacked) fail(`${path} is packed inside app.asar, not unpacked`);
  }
  const moduleCount = entries.filter((p) => /^\/packages\/server\/node_modules\/(@[^/]+\/)?[^/@]+\/package\.json$/.test(p)).length;
  ok("3 asar", `${entries.length} entries incl. ${ASAR_REQUIRED.join(", ")}; ${moduleCount} node_modules packages; none of standalone.js, *.map, e2e/, .env, .ts; native files flagged unpacked`);

  // 4. Unpacked files and their modes.
  const modes = [];
  for (const { path, exec } of UNPACKED) {
    const file = join(unpacked, path);
    if (!existsSync(file)) fail(`app.asar.unpacked lacks ${path}`);
    const mode = statSync(file).mode & PERMISSION_BITS;
    if (exec && mode !== EXEC_MODE) fail(`${path} has mode 0o${mode.toString(8)}, want 0o755`);
    modes.push(`${path.split("/").pop()} 0o${mode.toString(8)}`);
  }
  ok("4 unpacked", modes.join(", "));

  // 5. The bundled claude runs (no API call). HOME is a throwaway dir.
  const claudeHome = mkdtempSync(join(tmpdir(), "aftermath-claude-home-"));
  try {
    const claude = join(unpacked, `packages/server/node_modules/${SDK_PLATFORM_PACKAGE}/claude`);
    const startedAt = Date.now();
    const result = spawnSync(claude, ["--version"], {
      encoding: "utf8",
      timeout: CLAUDE_VERSION_TIMEOUT_MS,
      env: { PATH: process.env.PATH ?? "", HOME: claudeHome, CLAUDE_CONFIG_DIR: join(claudeHome, ".claude") },
    });
    if (result.error) fail(`claude --version: ${result.error.message}`);
    if (result.status !== 0) fail(`claude --version exited ${result.status ?? result.signal}: ${result.stderr.trim()}`);
    ok("5 claude --version", `${result.stdout.trim()} in ${Date.now() - startedAt} ms`);
  } finally {
    rmSync(claudeHome, { recursive: true, force: true });
  }

  // 7. The iOS device helper (device panel Task 5): in Contents/Resources, executable, arm64,
  // signed ad hoc with the hardened runtime and its own entitlements (none: review I1), and it runs
  // signed: `--probe` loads Xcode's private frameworks and answers ok. The notices ship in the
  // asar, byte-identical.
  const helper = join(resources, DEVICE_HELPER);
  if (!existsSync(helper)) fail(`Contents/Resources lacks ${DEVICE_HELPER}`);
  const helperMode = statSync(helper).mode & PERMISSION_BITS;
  if (helperMode !== EXEC_MODE) fail(`${DEVICE_HELPER} has mode 0o${helperMode.toString(8)}, want 0o755`);
  if (!isArm64MachO(helper)) fail(`${DEVICE_HELPER} is not an arm64 Mach-O binary`);
  const helperVerify = capture("codesign", ["--verify", "--strict", helper]);
  if (helperVerify.status !== 0) fail(`codesign --verify --strict ${DEVICE_HELPER}: ${helperVerify.stderr.trim()}`);
  const helperDetails = capture("codesign", ["-dvv", helper]);
  const helperText = `${helperDetails.stdout}${helperDetails.stderr}`;
  const helperFlags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(helperText)?.[1]?.split(",") ?? [];
  const helperSignature = signatureOf(helperText);
  if (helperSignature !== signature) fail(`codesign -dv ${DEVICE_HELPER}: signed ${helperSignature ?? "by nothing known"}, the app ${signature}`);
  if (teamIdentifierOf(helperText) !== team) fail(`codesign -dv ${DEVICE_HELPER}: TeamIdentifier ${teamIdentifierOf(helperText) ?? "not set"}, the app's ${team ?? "not set"}`);
  if (!helperFlags.includes("runtime")) fail(`codesign -dv ${DEVICE_HELPER}: no runtime flag (flags ${helperFlags.join(",")})`);
  if (helperFlags.includes("linker-signed")) fail(`${DEVICE_HELPER} still carries only the linker's signature (the staging step did not sign it)`);
  const helperEnts = capture("codesign", ["-d", "--entitlements", "-", "--xml", helper]);
  const helperEntKeys = [...`${helperEnts.stdout}`.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  if (!isDeepStrictEqual(helperEntKeys, [...DEVICE_HELPER_ENTITLEMENTS].sort())) fail(`${DEVICE_HELPER} entitlements are ${helperEntKeys.join(", ") || "(none)"}, want ${DEVICE_HELPER_ENTITLEMENTS.join(", ") || "none"}`);
  const probe = spawnSync(helper, ["--probe"], { encoding: "utf8", timeout: HELPER_PROBE_TIMEOUT_MS, env: { PATH: process.env.PATH ?? "" } });
  if (probe.error) fail(`${DEVICE_HELPER} --probe: ${probe.error.message}`);
  if (probe.status !== 0) fail(`${DEVICE_HELPER} --probe exited ${probe.status ?? probe.signal}: ${probe.stderr.trim()}`);
  let probeJson;
  try {
    probeJson = JSON.parse(probe.stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    fail(`${DEVICE_HELPER} --probe printed no JSON: ${probe.stdout.trim()}`);
  }
  if (probeJson.ok !== true) fail(`${DEVICE_HELPER} --probe (signed, hardened runtime) did not load Xcode's frameworks: ${JSON.stringify(probeJson)}`);
  const notices = asar.extractFile(asarPath, DEVICE_HELPER_NOTICES_ASAR.slice(1));
  if (!notices.equals(readFileSync(abs(DEVICE_HELPER_NOTICES)))) fail(`app.asar${DEVICE_HELPER_NOTICES_ASAR} differs from ${DEVICE_HELPER_NOTICES}`);
  ok(
    "7 device helper",
    `Contents/Resources/${DEVICE_HELPER} 0o755 arm64; signed ${helperSignature === "adhoc" ? "ad hoc" : `by ${helperSignature}`}, flags ${helperFlags.join(",")}, entitlements ${helperEntKeys.join(", ") || "none"}; --probe ok (${probeJson.simulatorKitPath ?? "?"}); notices in app.asar`,
  );

  // 7b. Computer use (decision 2026-12-12): "Aftermath Computer Use.app" ships beside the helper with
  // its OWN identity (bundle id and code identifier co.getaftermath.computer-use), so macOS grants it,
  // never Aftermath, Screen Recording and Accessibility.
  const cuApp = join(resources, COMPUTER_USE_APP);
  if (!existsSync(cuApp)) fail(`Contents/Resources lacks ${COMPUTER_USE_APP}`);
  const cuVerify = capture("codesign", ["--verify", "--strict", "--deep", cuApp]);
  if (cuVerify.status !== 0) fail(`codesign --verify --strict ${COMPUTER_USE_APP}: ${cuVerify.stderr.trim()}`);
  const cuDetails = capture("codesign", ["-dvv", cuApp]);
  const cuText = `${cuDetails.stdout}${cuDetails.stderr}`;
  const cuIdentifier = /^Identifier=(.+)$/m.exec(cuText)?.[1]?.trim();
  if (cuIdentifier !== COMPUTER_USE_BUNDLE_ID) fail(`${COMPUTER_USE_APP} is signed as ${cuIdentifier ?? "nothing"}, want ${COMPUTER_USE_BUNDLE_ID}`);
  // Signed by the app's own identity (and team), with the hardened runtime: a release must be notarizable whole.
  const cuSignature = signatureOf(cuText);
  if (cuSignature !== signature) fail(`codesign -dv ${COMPUTER_USE_APP}: signed ${cuSignature ?? "by nothing known"}, the app ${signature}`);
  if (teamIdentifierOf(cuText) !== team) fail(`codesign -dv ${COMPUTER_USE_APP}: TeamIdentifier ${teamIdentifierOf(cuText) ?? "not set"}, the app's ${team ?? "not set"}`);
  const cuFlags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(cuText)?.[1]?.split(",") ?? [];
  if (!cuFlags.includes("runtime")) fail(`codesign -dv ${COMPUTER_USE_APP}: no runtime flag (flags ${cuFlags.join(",")})`);
  const cuPlist = capture("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", join(cuApp, "Contents/Info.plist")]);
  if (cuPlist.stdout.trim() !== COMPUTER_USE_BUNDLE_ID) fail(`${COMPUTER_USE_APP}'s bundle id is ${cuPlist.stdout.trim()}, want ${COMPUTER_USE_BUNDLE_ID}`);
  ok("7b computer use", `Contents/Resources/${COMPUTER_USE_APP} signed as ${COMPUTER_USE_BUNDLE_ID} (its own TCC identity)`);

  // 6. The stamp in the shipped asar is the stage's.
  const shipped = JSON.parse(asar.extractFile(asarPath, "package.json").toString("utf8"));
  if (!isDeepStrictEqual(shipped.aftermathBuild, stamp)) fail("the asar package.json stamp differs from the stage's");
  ok("6 stamp", `asar aftermathBuild equals the stage's (commit ${stamp.commit})`);

  // 8. Remote access (Task 13): the local network keys in the built Info.plist, exactly as the
  // builder config sets them, and the Bonjour type is the contract's own service type.
  const { LOCAL_NETWORK_USAGE, BONJOUR_SERVICES } = await import(pathToFileURL(BUILDER_CONFIG).href);
  const contractType = CONTRACT_BONJOUR_TYPE.exec(readFileSync(abs(CONTRACTS_REMOTE), "utf8"))?.[1];
  if (contractType === undefined) fail(`${CONTRACTS_REMOTE} has no BONJOUR_SERVICE_TYPE`);
  if (!isDeepStrictEqual(BONJOUR_SERVICES, [contractType])) fail(`electron-builder config's NSBonjourServices ${JSON.stringify(BONJOUR_SERVICES)} is not [${contractType}]`);
  const plistJson = capture("plutil", ["-convert", "json", "-o", "-", join(appPath, INFO_PLIST)]);
  if (plistJson.status !== 0) fail(`plutil ${INFO_PLIST}: ${plistJson.stderr.trim()}`);
  const plist = JSON.parse(plistJson.stdout);
  if (typeof LOCAL_NETWORK_USAGE !== "string" || LOCAL_NETWORK_USAGE === "") fail("electron-builder config has no LOCAL_NETWORK_USAGE");
  if (plist.NSLocalNetworkUsageDescription !== LOCAL_NETWORK_USAGE) fail(`${INFO_PLIST} NSLocalNetworkUsageDescription is ${JSON.stringify(plist.NSLocalNetworkUsageDescription)}`);
  if (!isDeepStrictEqual(plist.NSBonjourServices, BONJOUR_SERVICES)) fail(`${INFO_PLIST} NSBonjourServices is ${JSON.stringify(plist.NSBonjourServices)}`);
  ok("8 local network", `${INFO_PLIST} NSLocalNetworkUsageDescription set; NSBonjourServices ${JSON.stringify(plist.NSBonjourServices)} (contracts BONJOUR_SERVICE_TYPE)`);

  // 9. Dictation: macOS asks for the microphone (and for speech recognition) in the app's name,
  // with the builder config's own words; the hardened runtime admits the microphone only with the
  // audio-input entitlement (checked with the others in 1).
  const { MICROPHONE_USAGE, SPEECH_RECOGNITION_USAGE } = await import(pathToFileURL(BUILDER_CONFIG).href);
  if (typeof MICROPHONE_USAGE !== "string" || MICROPHONE_USAGE === "") fail("electron-builder config has no MICROPHONE_USAGE");
  if (typeof SPEECH_RECOGNITION_USAGE !== "string" || SPEECH_RECOGNITION_USAGE === "") fail("electron-builder config has no SPEECH_RECOGNITION_USAGE");
  if (plist.NSMicrophoneUsageDescription !== MICROPHONE_USAGE) fail(`${INFO_PLIST} NSMicrophoneUsageDescription is ${JSON.stringify(plist.NSMicrophoneUsageDescription)}`);
  if (plist.NSSpeechRecognitionUsageDescription !== SPEECH_RECOGNITION_USAGE) fail(`${INFO_PLIST} NSSpeechRecognitionUsageDescription is ${JSON.stringify(plist.NSSpeechRecognitionUsageDescription)}`);
  ok("9 dictation", `${INFO_PLIST} NSMicrophoneUsageDescription and NSSpeechRecognitionUsageDescription set`);

  // 10. The app's URL scheme: the auth Worker's /done page opens `aftermath://signed-in` to bring
  // the app to the front, so the built Info.plist must claim `aftermath` (CFBundleURLTypes).
  const { URL_SCHEMES } = await import(pathToFileURL(BUILDER_CONFIG).href);
  const claimed = (Array.isArray(plist.CFBundleURLTypes) ? plist.CFBundleURLTypes : []).flatMap((t) => (Array.isArray(t?.CFBundleURLSchemes) ? t.CFBundleURLSchemes : []));
  if (!isDeepStrictEqual(claimed, URL_SCHEMES)) fail(`${INFO_PLIST} CFBundleURLTypes schemes are ${JSON.stringify(claimed)}, not ${JSON.stringify(URL_SCHEMES)}`);
  ok("10 url scheme", `${INFO_PLIST} CFBundleURLTypes ${JSON.stringify(claimed)}`);
};

const main = async () => {
  const startedAt = Date.now();
  const skipBuild = process.argv.includes("--skip-build");
  if (process.platform !== "darwin" || process.arch !== "arm64") fail("packaging targets macOS arm64 only");

  if (!skipBuild) {
    const inputsBefore = hashInputs();
    run(vpBinary(), ["run", "build"]);
    writeBuildStamp(inputsBefore);
  }
  checkDistFresh();

  const signing = resolveSigningIdentity();
  if (signing.kind === "identity") ok("signing", `${signing.name} (${signing.hash}, from ${signing.source}): macOS keeps privacy grants across updates`);
  else if (signing.source === "env") ok("signing", `ad hoc (${SIGN_IDENTITY_ENV}=-)`);
  else log(`WARN signing: ad hoc — no Developer ID or "${LOCAL_IDENTITY_NAME}" identity in the keychain, so macOS treats each build as a new app and privacy grants (Local Network) reset on update.`);

  const stage = abs(STAGE_DIR);
  const chunks = stagePayload(stage);
  const helper = await stageDeviceHelper(signing);
  await stageComputerUse(signing);
  const stamp = writeStageManifest(stage, chunks, helper);
  deployExternals(stage);
  run(process.execPath, [join(ROOT, "scripts/node-pty-helper.mjs"), join(stage, "packages/server/node_modules")]);
  run(process.execPath, [
    join(ROOT, "scripts/check-externals.mjs"),
    join(stage, "packages/server/dist"),
    join(stage, "packages/server/package.json"),
    join(stage, "apps/desktop/dist"),
  ]);

  rmSync(abs(RELEASE_DIR), { recursive: true, force: true });
  const expectedFuses = await runBuilder(signing);
  await postChecks(stamp, expectedFuses);

  const du = capture("du", ["-sk", abs(APP_PATH)]);
  const sizeKb = Number.parseInt(du.stdout, 10);
  log(`app size: ${sizeKb} KiB (${(sizeKb / 1024).toFixed(1)} MiB) — ${APP_PATH}`);
  log(`done in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`[package] FAIL ${error instanceof PackageError ? error.message : (error?.stack ?? error)}`);
    process.exit(1);
  });
}
