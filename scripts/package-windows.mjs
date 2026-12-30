// Builds the Windows app: `Aftermath-<version>-<arch>.exe` in apps/desktop/release.
//
// Usage: node scripts/package-windows.mjs [--skip-build] [--dir | --server-only]
//   --skip-build   package the dists that are there (they must have been built for Windows)
//   --dir          only the unpacked app (release/win-unpacked), no installer
//   --server-only  only its Linux side (.stage-linux/), which scripts/check-windows-app.mjs starts
//
// Runs on Linux: the server the app carries is a Linux one, for the processor this runs on. The installer
// needs Wine (wine32), which runs on x64 alone: on ARM, only --dir and --server-only work.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_NAME, STAGE_DIR as STAGE } from "../apps/desktop/electron-builder.config.mjs";
import { windowsConfig } from "../apps/desktop/electron-builder.windows.mjs";
import { serverRuntimeChunks } from "./check-externals.mjs";
import { putServerModules, run, target } from "./server-payload.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = join(ROOT, "apps/desktop/release");
/** The Node the server runs on there; the cloud hosts run the same line (infra/cloud-host/Dockerfile). */
const NODE_VERSION = "24.24.0";
/** nodejs.org/dist/v<version>/SHASUMS256.txt */
const NODE_SHA256 = {
  x64: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  arm64: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
};
const MACHINE = { x64: "x86_64", arm64: "aarch64" };
const args = process.argv.slice(2);
const at = (path) => join(ROOT, path);
const log = (line) => console.log(`[package-windows] ${line}`);
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const nodeBinary = async (cache) => {
  const name = `node-v${NODE_VERSION}-${target}`;
  const archive = join(cache, `${name}.tar.gz`);
  if (!existsSync(archive) || sha256(archive) !== NODE_SHA256[process.arch]) {
    mkdirSync(cache, { recursive: true });
    run("curl", ["-fsSL", "-o", archive, `https://nodejs.org/dist/v${NODE_VERSION}/${name}.tar.gz`]);
    if (sha256(archive) !== NODE_SHA256[process.arch]) throw new Error(`${name} is not the file Node published`);
  }
  run("tar", ["-xzf", archive, "-C", cache, `${name}/bin/node`, `${name}/LICENSE`]);
  return join(cache, name);
};

/** The Linux side: Node, the server and its packages, as one archive named after its content. */
const linuxSide = async (version) => {
  const work = at("apps/desktop/.stage-linux");
  rmSync(work, { recursive: true, force: true });
  const server = join(work, "server");
  mkdirSync(join(server, "dist"), { recursive: true });
  const dist = at("packages/server/dist");
  for (const chunk of serverRuntimeChunks(dist, ["main.js", "wsl.js"])) {
    mkdirSync(dirname(join(server, "dist", chunk)), { recursive: true });
    cpSync(join(dist, chunk), join(server, "dist", chunk));
  }
  cpSync(join(dist, "licenses"), join(server, "dist/licenses"), { recursive: true });
  putServerModules(server);
  const node = await nodeBinary(at("node_modules/.cache/aftermath-node"));
  cpSync(join(node, "bin/node"), join(server, "node"));
  cpSync(join(node, "LICENSE"), join(server, "dist/licenses/node-LICENSE"));
  const out = join(work, "out");
  mkdirSync(out);
  const archive = join(out, "server.tar.gz");
  run("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-I", "gzip -n", "-cf", archive, "-C", server, "."]);
  writeFileSync(join(out, "server.json"), `${JSON.stringify({ id: `${version}-${sha256(archive).slice(0, 12)}`, machine: MACHINE[process.arch] })}\n`);
  rmSync(server, { recursive: true });
  log(`the Linux side: ${Math.round(statSync(archive).size / 1024 / 1024)} MB`);
  return out;
};

const main = async () => {
  if (process.platform !== "linux" || NODE_SHA256[process.arch] === undefined) throw new Error("runs on Linux, x64 or arm64: the app carries a Linux server");
  if (!args.includes("--skip-build")) {
    const env = { ...process.env, AFTERMATH_TARGET_OS: "windows" };
    for (const dir of ["apps/web", "packages/server", "apps/desktop"]) run("pnpm", ["run", "build"], { cwd: at(dir), env });
  }
  if (!readFileSync(at("apps/desktop/dist/main.js"), "utf8").includes("Set up Linux on this PC")) throw new Error("the desktop dist is not Windows': run without --skip-build");
  const { version } = JSON.parse(readFileSync(at("apps/desktop/package.json"), "utf8"));
  const out = await linuxSide(version);
  if (args.includes("--server-only")) return;

  rmSync(STAGE, { recursive: true, force: true });
  for (const path of ["apps/desktop/dist/main.js", "apps/desktop/dist/preload.cjs", "apps/web/dist"]) {
    mkdirSync(dirname(join(STAGE, path)), { recursive: true });
    cpSync(at(path), join(STAGE, path), { recursive: true });
  }
  writeFileSync(join(STAGE, "package.json"), `${JSON.stringify({ name: "aftermath", productName: PRODUCT_NAME, version, author: "Aftermath", description: PRODUCT_NAME, type: "module", main: "apps/desktop/dist/main.js" }, null, 2)}\n`);

  const { build, Platform, Arch } = createRequire(at("apps/desktop/package.json"))("electron-builder");
  for (const key of Object.keys(process.env)) if (/^npm_/i.test(key)) delete process.env[key];
  process.env.npm_config_user_agent = "traversal";
  await build({
    projectDir: STAGE,
    config: windowsConfig(process.arch, out),
    targets: Platform.WINDOWS.createTarget(args.includes("--dir") ? "dir" : "nsis", Arch[process.arch]),
    publish: "never",
  });
  const unpacked = join(RELEASE, process.arch === "x64" ? "win-unpacked" : `win-${process.arch}-unpacked`);
  for (const file of ["Aftermath.exe", "resources/linux/server.json", "resources/linux/server.tar.gz"]) if (!existsSync(join(unpacked, file))) throw new Error(`${file} is not in the app`);
  for (const f of readdirSync(RELEASE).filter((n) => n.startsWith(`Aftermath-${version}-`) && n.endsWith(".exe"))) log(`made apps/desktop/release/${f} (${Math.round(statSync(join(RELEASE, f)).size / 1024 / 1024)} MB)`);
};

await main().then(
  () => log("done"),
  (error) => {
    console.error(`[package-windows] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
