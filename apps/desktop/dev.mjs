// Dev runner: web dev server + Electron against it. No extra dependencies.
// Each child runs in its own process group (`detached`), and the whole group is
// signalled on the way out, so `vp run`'s grandchildren (the Vite server) and
// Electron's helpers never outlive this script.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { hostOs } from "../../scripts/os-words.mjs";

// The builds below inherit it: the words and keys of this machine's system.
process.env.AFTERMATH_TARGET_OS ||= hostOs();

// AFTERMATH_DEV_PORT moves the dev server off 5173 when another project holds it;
// vite.config.ts reads the same variable.
const DEFAULT_DEV_PORT = "5173";
const DEV_PORT = process.env.AFTERMATH_DEV_PORT || DEFAULT_DEV_PORT;
const WEB_URL = `http://localhost:${DEV_PORT}`;
const WAIT_MS = 30_000;
const POLL_MS = 300;
const require = createRequire(import.meta.url);
const electronPath = require("electron");
const vp = process.env.VP_BIN ?? "vp";

/** @type {import("node:child_process").ChildProcess[]} */
const groups = [];
const run = (cmd, args, opts) => {
  const child = spawn(cmd, args, { stdio: "inherit", detached: true, ...opts });
  groups.push(child);
  return child;
};
// Signal the group even if its leader already exited: grandchildren may remain.
const killGroup = (child) => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // group already gone
  }
};
let exiting = false;
const shutdown = (code) => {
  if (exiting) return;
  exiting = true;
  for (const child of groups) killGroup(child);
  process.exit(code);
};
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// A finished build step leaves nothing behind; drop its group so a recycled pid is never signalled.
const sh = (cmd) =>
  new Promise((res, rej) => {
    const child = run("sh", ["-c", cmd]);
    child.on("exit", (c) => {
      groups.splice(groups.indexOf(child), 1);
      if (c === 0) res();
      else rej(new Error(cmd));
    });
  });

await sh(
  `${vp} run --filter @aftermath/server build && ${vp} run --filter @aftermath/desktop build && ${vp} run --filter @aftermath/web build:guest`,
);
const web = run(vp, ["run", "--filter", "@aftermath/web", "dev"]);
web.on("exit", (code) => {
  console.error(`[dev] web dev server exited (${code ?? "signal"})`);
  shutdown(code ?? 1);
});

const deadline = Date.now() + WAIT_MS;
while (Date.now() < deadline) {
  try {
    if ((await fetch(WEB_URL)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, POLL_MS));
}

const electron = run(electronPath, ["dist/main.js"], {
  env: { ...process.env, AFTERMATH_RENDERER_URL: WEB_URL },
});
electron.on("exit", (code) => shutdown(code ?? 0));
