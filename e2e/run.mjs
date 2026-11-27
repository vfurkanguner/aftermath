// `vp run e2e -- --grep x` forwards its args with the literal `--`, and Playwright reads
// everything after a `--` as file filters. Drop that one separator, then run Playwright.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEPARATOR = "--";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args[0] === SEPARATOR) args.shift();

const result = spawnSync(
  join(root, "node_modules", ".bin", "playwright"),
  ["test", "-c", join(root, "e2e", "playwright.config.ts"), ...args],
  { cwd: root, stdio: "inherit" },
);
process.exit(result.status ?? 1);
