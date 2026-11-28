// node-pty@1.1.0 ships prebuilds/darwin-*/spawn-helper as mode 0644, and it
// posix_spawns that helper for every PTY. Give it the exec bit after install.
//
// Usage: node scripts/node-pty-helper.mjs [<node_modules dir>]
// With no argument it fixes the workspace install (resolved from packages/server) and
// exits 0 quietly when node-pty is absent. With a node_modules dir (the packaging stage)
// it fixes `<dir>/node-pty`, and a missing node-pty is an error.
import { createRequire } from "node:module";
import { accessSync, chmodSync, constants, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXEC_MODE = 0o755;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeModulesArg = process.argv[2];

let pkgDir;
if (nodeModulesArg !== undefined) {
  pkgDir = join(resolve(nodeModulesArg), "node-pty");
  if (!existsSync(join(pkgDir, "package.json"))) {
    console.error(`[node-pty-helper] node-pty not found in ${resolve(nodeModulesArg)}`);
    process.exit(1);
  }
} else {
  const require = createRequire(join(root, "packages/server/package.json"));
  try {
    pkgDir = dirname(require.resolve("node-pty/package.json"));
  } catch {
    process.exit(0);
  }
}

const prebuilds = join(pkgDir, "prebuilds");
let fixed = 0;
if (existsSync(prebuilds)) {
  for (const dir of readdirSync(prebuilds)) {
    if (!dir.startsWith("darwin-")) continue;
    const helper = join(prebuilds, dir, "spawn-helper");
    if (!existsSync(helper)) continue;
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, EXEC_MODE);
      fixed += 1;
    }
  }
}
console.log(`[postinstall] node-pty spawn-helper: ${fixed} fixed`);
