// The server's runtime packages for the Linux it is built on, as real folders: what the Linux app
// (package-linux.mjs) and the Windows app's Linux side (package-windows.mjs) both carry.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (path) => join(ROOT, path);
export const target = `linux-${process.arch}`;
/** Loaded from disk, never from inside an archive. */
export const BINARIES = [`node-pty/prebuilds/${target}/pty.node`, `@anthropic-ai/claude-agent-sdk-${target}/claude`];

export const run = (command, argv, options = {}) => {
  const r = spawnSync(command, argv, { cwd: ROOT, stdio: "inherit", ...options });
  if (r.error || r.status !== 0) throw new Error(`${command} ${argv.join(" ")}: ${r.error?.message ?? `exit ${r.status ?? r.signal}`}`);
};

/** `e_machine` of the ELF files this processor runs. */
const ELF_MACHINE = { x64: 0x3e, arm64: 0xb7 };
export const isOurElf = (file) => {
  if (!existsSync(file)) return false;
  const head = readFileSync(file).subarray(0, 20);
  return head.readUInt32BE(0) === 0x7f454c46 && head.readUInt16LE(18) === ELF_MACHINE[process.arch];
};

/** Fills `<dir>/package.json` and `<dir>/node_modules` with the server's own dependencies. */
export const putServerModules = (dir) => {
  const deployed = mkdtempSync(join(tmpdir(), "aftermath-deploy-"));
  rmSync(deployed, { recursive: true });
  run("pnpm", ["--filter", "@aftermath/server", "deploy", "--prod", "--offline", "--trust-lockfile", "--config.node-linker=hoisted", deployed]);
  for (const name of [".pnpm", ".bin", ".modules.yaml", ".pnpm-workspace-state-v1.json"]) rmSync(join(deployed, "node_modules", name), { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(deployed, "package.json"), join(dir, "package.json"));
  const modules = join(dir, "node_modules");
  cpSync(join(deployed, "node_modules"), modules, { recursive: true, verbatimSymlinks: true });
  rmSync(deployed, { recursive: true, force: true });
  const links = [];
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const stat = lstatSync(join(folder, name));
      if (stat.isSymbolicLink()) links.push(relative(modules, join(folder, name)));
      else if (stat.isDirectory()) walk(join(folder, name));
    }
  };
  walk(modules);
  if (links.length > 0) throw new Error(`the deploy left symlinks: ${links.slice(0, 5).join(", ")}`);
  const scope = join(modules, "@anthropic-ai");
  for (const name of readdirSync(scope)) if (name.startsWith("claude-agent-sdk-") && name !== `claude-agent-sdk-${target}`) rmSync(join(scope, name), { recursive: true, force: true });

  // node-pty ships no Linux binary: built here, from its own sources, against Node's stable ABI (N-API),
  // so it loads in Node and in Electron. Needs a C++ compiler, make and Python.
  const pty = join(modules, "node-pty");
  const nodeGyp = createRequire(createRequire(at("apps/desktop/package.json")).resolve("electron-builder")).resolve("node-gyp/bin/node-gyp.js", { paths: [at("node_modules/.pnpm/node_modules")] });
  const headers = join(dirname(process.execPath), "..");
  run(process.execPath, [nodeGyp, "rebuild", ...(existsSync(join(headers, "include/node/node_api.h")) ? [`--nodedir=${headers}`] : [])], { cwd: pty });
  mkdirSync(join(pty, "prebuilds", target), { recursive: true });
  cpSync(join(pty, "build/Release/pty.node"), join(pty, "prebuilds", target, "pty.node"));
  rmSync(join(pty, "build"), { recursive: true, force: true });
  for (const binary of BINARIES) if (!isOurElf(join(modules, binary))) throw new Error(`${binary} is missing or not a ${target} binary`);
};
