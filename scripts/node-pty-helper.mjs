// node-pty@1.1.0 ships prebuilds/darwin-*/spawn-helper as mode 0644, and it
// posix_spawns that helper for every PTY. Give it the exec bit after install.
import { createRequire } from "node:module";
import { accessSync, chmodSync, constants, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXEC_MODE = 0o755;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/server/package.json"));

let pkgPath;
try {
  pkgPath = require.resolve("node-pty/package.json");
} catch {
  process.exit(0);
}

const prebuilds = join(dirname(pkgPath), "prebuilds");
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
