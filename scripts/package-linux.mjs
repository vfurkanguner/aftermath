// Builds the Linux app: `Aftermath-<version>-<arch>.AppImage` and `.deb` in apps/desktop/release.
//
// Usage: node scripts/package-linux.mjs [--skip-build] [--dir]
//   --skip-build  package the dists that are there (they must have been built for Linux)
//   --dir         only the unpacked app (release/linux-unpacked), for a quick look
//
// Runs on Linux, for the processor it runs on: the payload holds that system's own binaries (the
// terminal's, the bundled Claude Code's). The macOS app is scripts/package.mjs.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { EXECUTABLE, LINUX_ARCHES, linuxConfig } from "../apps/desktop/electron-builder.linux.mjs";
import { PRODUCT_NAME, STAGE_DIR as STAGE } from "../apps/desktop/electron-builder.config.mjs";
import { serverRuntimeChunks } from "./check-externals.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = join(ROOT, "apps/desktop/release");
const OS = "linux";
const args = process.argv.slice(2);
const fail = (message) => {
  console.error(`[package-linux] FAILED: ${message}`);
  process.exit(1);
};
const log = (line) => console.log(`[package-linux] ${line}`);
const run = (command, argv, options = {}) => {
  const r = spawnSync(command, argv, { cwd: ROOT, stdio: "inherit", ...options });
  if (r.error || r.status !== 0) fail(`${command} ${argv.join(" ")}: ${r.error?.message ?? `exit ${r.status ?? r.signal}`}`);
};
const at = (path) => join(ROOT, path);

if (process.platform !== OS) fail("the Linux app is built on Linux");
if (!LINUX_ARCHES.includes(process.arch)) fail(`no Linux app for ${process.arch}`);
const target = `${OS}-${process.arch}`;

if (!args.includes("--skip-build")) {
  const env = { ...process.env, AFTERMATH_TARGET_OS: OS };
  for (const dir of ["apps/web", "packages/server", "apps/desktop"]) run("pnpm", ["run", "build"], { cwd: at(dir), env });
}

// 1. The payload, at the monorepo's own paths (as the macOS app's).
rmSync(STAGE, { recursive: true, force: true });
const put = (from, to = from) => {
  if (!existsSync(at(from))) fail(`${from} is missing: run without --skip-build`);
  mkdirSync(dirname(join(STAGE, to)), { recursive: true });
  cpSync(at(from), join(STAGE, to), { recursive: true });
};
const { version } = JSON.parse(readFileSync(at("apps/desktop/package.json"), "utf8"));
for (const file of ["main.js", "preload.cjs"]) put(`apps/desktop/dist/${file}`);
if (!/setTitleBarOverlay/.test(readFileSync(at("apps/desktop/dist/main.js"), "utf8")) || !readFileSync(at("apps/desktop/dist/preload.cjs"), "utf8").includes("aftermathShell")) fail("the desktop dist is not this app's");
put("apps/web/dist");
const page = readdirSync(at("apps/web/dist/assets")).filter((f) => f.endsWith(".js"));
if (page.some((f) => readFileSync(at(`apps/web/dist/assets/${f}`), "utf8").includes("Only on this Mac"))) fail("the web dist was built for macOS: run without --skip-build");
for (const chunk of serverRuntimeChunks(at("packages/server/dist"))) put(`packages/server/dist/${chunk}`);
put("packages/server/dist/licenses");
writeFileSync(join(STAGE, "package.json"), `${JSON.stringify({ name: EXECUTABLE, productName: PRODUCT_NAME, version, type: "module", main: "apps/desktop/dist/main.js", homepage: "https://getaftermath.co", desktopName: `${EXECUTABLE}.desktop` }, null, 2)}\n`);

// 2. The server's runtime packages, as real folders.
const deployed = mkdtempSync(join(tmpdir(), "aftermath-deploy-"));
rmSync(deployed, { recursive: true });
run("pnpm", ["--filter", "@aftermath/server", "deploy", "--prod", "--offline", "--trust-lockfile", "--config.node-linker=hoisted", deployed]);
for (const name of [".pnpm", ".bin", ".modules.yaml", ".pnpm-workspace-state-v1.json"]) rmSync(join(deployed, "node_modules", name), { recursive: true, force: true });
cpSync(join(deployed, "package.json"), join(STAGE, "packages/server/package.json"));
const modules = join(STAGE, "packages/server/node_modules");
cpSync(join(deployed, "node_modules"), modules, { recursive: true, verbatimSymlinks: true });
rmSync(deployed, { recursive: true, force: true });
const links = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const stat = lstatSync(join(dir, name));
    if (stat.isSymbolicLink()) links.push(relative(modules, join(dir, name)));
    else if (stat.isDirectory()) walk(join(dir, name));
  }
};
walk(modules);
if (links.length > 0) fail(`the deploy left symlinks: ${links.slice(0, 5).join(", ")}`);
const scope = join(modules, "@anthropic-ai");
for (const name of readdirSync(scope)) if (name.startsWith("claude-agent-sdk-") && name !== `claude-agent-sdk-${target}`) rmSync(join(scope, name), { recursive: true, force: true });
// node-pty ships no Linux binary: built here, from its own sources, against Node's stable ABI (N-API),
// so it loads in Electron too. Needs a C++ compiler, make and Python.
const pty = join(modules, "node-pty");
const nodeGyp = createRequire(createRequire(at("apps/desktop/package.json")).resolve("electron-builder")).resolve("node-gyp/bin/node-gyp.js", { paths: [at("node_modules/.pnpm/node_modules")] });
const headers = join(dirname(process.execPath), "..");
run(process.execPath, [nodeGyp, "rebuild", ...(existsSync(join(headers, "include/node/node_api.h")) ? [`--nodedir=${headers}`] : [])], { cwd: pty });
mkdirSync(join(pty, "prebuilds", target), { recursive: true });
cpSync(join(pty, "build/Release/pty.node"), join(pty, "prebuilds", target, "pty.node"));
rmSync(join(pty, "build"), { recursive: true, force: true });
/** `e_machine` of the ELF files this processor runs. */
const ELF_MACHINE = { x64: 0x3e, arm64: 0xb7 };
const isOurElf = (file) => {
  const head = readFileSync(file).subarray(0, 20);
  return head.readUInt32BE(0) === 0x7f454c46 && head.readUInt16LE(18) === ELF_MACHINE[process.arch];
};
const BINARIES = [`node-pty/prebuilds/${target}/pty.node`, `@anthropic-ai/claude-agent-sdk-${target}/claude`];
for (const binary of BINARIES) if (!existsSync(join(modules, binary)) || !isOurElf(join(modules, binary))) fail(`${binary} is missing or not a ${target} binary`);
log(`staged ${version} for ${target}`);

// 3. electron-builder.
const require = createRequire(at("apps/desktop/package.json"));
const { build, Platform, Arch } = require("electron-builder");
rmSync(join(RELEASE, "linux-unpacked"), { recursive: true, force: true });
const config = linuxConfig(process.arch);
// Its dependency collector reads the disk instead of running a package manager (scripts/package.mjs).
for (const key of Object.keys(process.env)) if (/^npm_/i.test(key)) delete process.env[key];
process.env.npm_config_user_agent = "traversal";
await build({
  projectDir: STAGE,
  config,
  targets: Platform.LINUX.createTarget(args.includes("--dir") ? "dir" : ["AppImage", "deb"], Arch[process.arch]),
  publish: "never",
}).catch((error) => fail(error instanceof Error ? error.message : String(error)));

// 4. What came out.
const unpacked = join(RELEASE, process.arch === "x64" ? "linux-unpacked" : `linux-${process.arch}-unpacked`);
const outside = join(unpacked, "resources/app.asar.unpacked/packages/server/node_modules");
for (const binary of BINARIES) if (!existsSync(join(outside, binary))) fail(`${binary} is not beside the asar`);
if (!isOurElf(join(unpacked, EXECUTABLE))) fail(`${EXECUTABLE} is not a ${target} program`);
if (!args.includes("--dir")) {
  const made = readdirSync(RELEASE).filter((f) => f.startsWith(`Aftermath-${version}-`) && /\.(?:AppImage|deb)$/.test(f));
  if (made.length < 2) fail(`expected an AppImage and a .deb, found ${made.join(", ") || "nothing"}`);
  for (const f of made) log(`made apps/desktop/release/${f} (${Math.round(lstatSync(join(RELEASE, f)).size / 1024 / 1024)} MB)`);
}
log("done");
