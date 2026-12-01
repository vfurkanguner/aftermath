import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/*
 * Phase 14, Task 12: stand-in devices and a seeded test report for the remote-access specs.
 *
 * Nothing real is ever touched: a fake `xcrun` lists `count` booted simulators in a scratch set (it
 * runs nothing and logs every call), and a stand-in device helper answers the probe, says hello,
 * streams tiny "keyframes" while resumed (no config) and logs the input it is sent. No simulator or emulator is
 * booted, listed or driven. The helper sends no H.264 config, so a renderer never builds a decoder
 * for the fake units (they count on the wire, and draw nothing). The app reaches them through its dev-only test switches
 * (`AFTERMATH_TEST_DEVICE_SET`, `AFTERMATH_TEST_XCRUN`, `AFTERMATH_TEST_DEVICE_HELPER`).
 */

export const STAND_IN_RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-26-0";
export const STAND_IN_SCREEN = { w: 402, h: 874, scale: 3 } as const;
/** The stand-in helper sends one "frame" this often while resumed. */
export const STAND_IN_FRAME_MS = 50;
/** `TEST_REPORTS_DIR` (server `kanban/engine.ts`): where a card's kept reports live under the data dir. */
export const TEST_REPORTS_DIR = "test-reports";
const DB_FILE = "aftermath.db";
const UDID_BYTES = 16;
const DEFAULT_COUNT = 2;

export type StandIns = {
  readonly dir: string;
  readonly env: Record<string, string>;
  readonly udids: string[];
  readonly names: string[];
  readonly inputLog: string;
  readonly xcrunLog: string;
};

/** `count` booted stand-in simulators; the caller removes `dir`. */
export function standInDevices(count = DEFAULT_COUNT): StandIns {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-p14-devices-"));
  const set = join(dir, "set");
  const inputLog = join(dir, "input.log");
  const xcrunLog = join(dir, "xcrun.log");
  writeFileSync(inputLog, "");
  writeFileSync(xcrunLog, "");
  const udids = Array.from({ length: count }, () => randomBytes(UDID_BYTES).toString("hex").toUpperCase());
  const names = udids.map((_, i) => `Stand-in ${i + 1}`);
  const devices = udids.map((udid, i) => ({ udid, name: names[i], state: "Booted", isAvailable: true }));
  const xcrun = join(dir, "xcrun");
  writeFileSync(
    xcrun,
    `#!${process.execPath}
// Phase 14 stand-in xcrun: booted simulators that do not exist; nothing real is ever run.
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(xcrunLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "simctl" && args.includes("list")) process.stdout.write(JSON.stringify({ devices: { ${JSON.stringify(STAND_IN_RUNTIME)}: ${JSON.stringify(devices)} } }));
process.exit(0);
`,
    { mode: 0o755 },
  );
  const helper = join(dir, "device-helper");
  writeFileSync(
    helper,
    `#!${process.execPath}
// Phase 14 stand-in device helper: hello, then a tiny keyframe every ${STAND_IN_FRAME_MS} ms while resumed; input is logged.
const { appendFileSync } = require("node:fs");
if (process.argv.includes("--probe")) {
  process.stdout.write(JSON.stringify({ ok: true, xcodePath: "stand-in", simulatorKitPath: "stand-in" }) + "\\n");
  process.exit(0);
}
const udid = process.argv[process.argv.indexOf("--udid") + 1];
const frame = (kind, body) => { const h = Buffer.alloc(5); h.writeUInt32BE(body.length + 1, 0); h[4] = kind; return Buffer.concat([h, body]); };
const json = (o) => process.stdout.write(frame(1, Buffer.from(JSON.stringify(o))));
json({ type: "hello", xcode: "stand-in", screen: ${JSON.stringify(STAND_IN_SCREEN)}, input: true, orientation: "portrait" });
let paused = true;
let ts = 0n;
setInterval(() => {
  if (paused) return;
  const b = Buffer.alloc(13);
  b[0] = 1;
  ts += 33000n;
  b.writeBigUInt64BE(ts, 1);
  b.write("unit", 9);
  process.stdout.write(frame(2, b));
}, ${STAND_IN_FRAME_MS});
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const n = pending.readUInt32BE(0);
    if (pending.length < 4 + n) break;
    const body = pending.subarray(5, 4 + n);
    pending = pending.subarray(4 + n);
    try {
      const m = JSON.parse(body.toString("utf8"));
      if (m.type === "pause") paused = true;
      else if (m.type === "resume") paused = false;
      else appendFileSync(${JSON.stringify(inputLog)}, JSON.stringify({ udid, ...m }) + "\\n");
    } catch {}
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return {
    dir,
    env: { AFTERMATH_TEST_DEVICE_SET: set, AFTERMATH_TEST_XCRUN: xcrun, AFTERMATH_TEST_DEVICE_HELPER: helper },
    udids,
    names,
    inputLog,
    xcrunLog,
  };
}

/** The input messages the stand-in helper of `udid` was sent (pause and resume excepted). */
export const inputsOf = (s: StandIns, udid: string): Record<string, unknown>[] =>
  readFileSync(s.inputLog, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.udid === udid);

/** Every simctl subcommand the stand-in xcrun was asked for (`simctl --set <dir> <verb> …`). */
export const simctlVerbs = (s: StandIns): string[] =>
  readFileSync(s.xcrunLog, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => (JSON.parse(l) as string[])[3] ?? "");

/**
 * A card's kept HTML report as a test run leaves it: the page under the host's `test-reports` and
 * the run's row (the newest `test` run of the card). Its text holds `marker`.
 */
export function seedTestReport(dataDir: string, cardId: string, marker: string): string {
  const dir = join(dataDir, TEST_REPORTS_DIR, `seed-${cardId}`);
  mkdirSync(dir, { recursive: true });
  const reportPath = join(dir, "report.html");
  writeFileSync(reportPath, `<!doctype html><title>${marker}</title><p>${marker}</p>`);
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, requested_at, ended_at, test_report)
       VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM card_runs WHERE card_id = ?), 'test', 'completed', 'seeded', '', 1, ?, ?, ?)`,
    ).run(`seed-${randomBytes(6).toString("hex")}`, cardId, cardId, now, now, JSON.stringify({ passed: 1, failed: 0, durationMs: 1, failures: [], reportPath }));
  } finally {
    db.close();
  }
  return reportPath;
}
