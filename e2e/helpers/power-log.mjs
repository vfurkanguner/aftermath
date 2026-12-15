// The sleep check e2e/run.mjs makes after a run on macOS: the Sleep, DarkWake and Wake events the
// power log (`pmset -g log`) recorded since the run started. A host that slept mid-run froze the
// app and expired timeouts on wake, so such a run is not evidence of anything.
//
// The log is read as a stream, line by line, never buffered whole: it holds weeks of assertion
// lines (every e2e run's `caffeinate` adds some) and grew past 256 MiB on the dev Mac (harness
// 2026-12-15), where a buffered read (spawnSync's maxBuffer) failed with ENOBUFS and every run
// ended "the power log could not be read" (run.mjs exit 1, board-e2e: "e2e/run.mjs exited 1 though
// no test failed").
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

export const PMSET = "/usr/bin/pmset";
/** `2026-11-27 11:10:17 +0300 Sleep  ...` / `DarkWake` / `Wake` lines of `pmset -g log`. */
const POWER_EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (Sleep|DarkWake|Wake)\s{2,}/;

/** The line, whitespace collapsed, when it is a sleep or wake event at or after `since`; else null. */
export function powerEventOf(line, since) {
  const m = POWER_EVENT.exec(line);
  if (m === null) return null;
  const at = Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
  return at >= since ? line.replace(/\s+/g, " ").trim() : null;
}

/**
 * The power log's sleep and wake events since `since` (epoch ms). `check`: "ok" (the log was read
 * to its end), "unavailable" (no pmset, it failed, or its output could not be read: the run cannot
 * show the host stayed awake) or "not-mac" (no check off macOS).
 */
export function powerEventsSince(since, { pmset = PMSET, platform = process.platform } = {}) {
  if (platform !== "darwin") return Promise.resolve({ check: "not-mac", events: [] });
  if (!existsSync(pmset)) return Promise.resolve({ check: "unavailable", events: [] });
  return new Promise((resolve) => {
    const events = [];
    let failed = false;
    const child = spawn(pmset, ["-g", "log"], { stdio: ["ignore", "pipe", "ignore"] });
    child.on("error", () => {
      failed = true;
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      const event = powerEventOf(line, since);
      if (event !== null) events.push(event);
    });
    child.on("close", (code) => {
      resolve(failed || code !== 0 ? { check: "unavailable", events: [] } : { check: "ok", events });
    });
  });
}
