// Dev runner: web dev server + Electron against it. No extra dependencies.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const WEB_URL = "http://localhost:5173";
const WAIT_MS = 30_000;
const require = createRequire(import.meta.url);
const electronPath = require("electron");
const run = (cmd, args, opts) => spawn(cmd, args, { stdio: "inherit", ...opts });

const vp = process.env.VP_BIN ?? "vp";
const sh = (cmd) => new Promise((res, rej) => run("sh", ["-c", cmd]).on("exit", (c) => (c === 0 ? res() : rej(new Error(cmd)))));

await sh(`${vp} run --filter @aftermath/server build && ${vp} run --filter @aftermath/desktop build`);
const web = run(vp, ["run", "--filter", "@aftermath/web", "dev"]);

const deadline = Date.now() + WAIT_MS;
while (Date.now() < deadline) {
  try { if ((await fetch(WEB_URL)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 300));
}

const electron = run(electronPath, ["dist/main.js"], {
  env: { ...process.env, AFTERMATH_RENDERER_URL: WEB_URL },
});
const stop = () => { web.kill(); electron.kill(); process.exit(0); };
electron.on("exit", (code) => { web.kill(); process.exit(code ?? 0); });
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
