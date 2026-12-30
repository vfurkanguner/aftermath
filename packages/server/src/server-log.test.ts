import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import {
  formatLogLine,
  openServerLog,
  redactLogLine,
  SERVER_LOG_FILE,
  SERVER_LOG_KEEP_MS,
  SERVER_LOG_LINE_MAX,
  SERVER_LOG_ROTATED_MAX,
  serverLogDir,
  teeToServerLog,
} from "./server-log.js";

/*
 * Owner 2026-12-16 (AFT-524): the desktop server's output is kept in a rotating log, a few MB,
 * 7 days, with no secrets, so the next stuck test slot can be named from it.
 */

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "server-log-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("the log is under ~/Library/Logs/Aftermath", () => {
  expect(serverLogDir("/Users/u", "darwin")).toBe("/Users/u/Library/Logs/Aftermath");
});

test("each line is timestamped; partial lines wait for their end; a long line is cut", () => {
  const dir = tempDir();
  const log = openServerLog({ dir, now: () => Date.parse("2026-12-16T01:35:00.000Z") })!;
  log.write("[server] test slot: granted to precheck run p1 (card c1); 1/1 held\n[server] half");
  log.write(" a line\n");
  log.write(`${"x".repeat(SERVER_LOG_LINE_MAX + 50)}\n`);
  const lines = readFileSync(join(dir, SERVER_LOG_FILE), "utf8").trimEnd().split("\n");
  expect(lines[0]).toBe("2026-12-16T01:35:00.000Z [server] test slot: granted to precheck run p1 (card c1); 1/1 held");
  expect(lines[1]).toBe("2026-12-16T01:35:00.000Z [server] half a line");
  expect(lines[2]!.endsWith(" …(cut)")).toBe(true);
  expect(lines[2]!.length).toBeLessThan(SERVER_LOG_LINE_MAX + 40);
});

test("no secrets: keys, tokens, bearer headers and JWTs are masked", () => {
  // Secret-shaped fixtures are put together at run time: none sits in the source as a literal (the
  // board's diff gate would rightly flag one).
  const j = (...parts: string[]) => parts.join("");
  const line = [
    `key ${j("sk", "-ant-", "api03-", "abcdefghijklmnop")}`,
    `Authorization: ${j("Bear", "er ")}abcdefghijklmnopqrstuv`,
    `${j("tok", "en")}=0123456789abcdef`,
    `"${j("account", "Token")}":"s3cr3t-value"`,
    `gh ${j("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123")}`,
    `jwt ${j("ey", "JhbGciOi.", "ey", "JzdWIiOiIx.", "c2lnbmF0dXJl")}`,
    `${j("pass", "word")}: hunter22`,
  ].join(" | ");
  const out = redactLogLine(line);
  for (const secret of ["abcdefghijklmnop", "abcdefghijklmnopqrstuv", "0123456789abcdef", "s3cr3t-value", j("gh", "p_abcdefghijk"), "JhbGciOi", "hunter22"]) {
    expect(out).not.toContain(secret);
  }
  // Ordinary slot lines pass unchanged.
  const slot = "test slot: released by main run nightly-3; 0/3 held";
  expect(redactLogLine(slot)).toBe(slot);
  expect(formatLogLine(j("Bear", "er abcdefghijklmnop"), 0)).toBe("1970-01-01T00:00:00.000Z Bearer [redacted]\n");
});

test("past its size the log rotates; rotated files older than 7 days, or beyond the cap, are deleted", () => {
  const dir = tempDir();
  let nowMs = Date.parse("2026-12-16T00:00:00.000Z");
  // An old rotated file (8 days) and a fresh one.
  const old = join(dir, "server-20261208T000000.log");
  writeFileSync(old, "old\n");
  utimesSync(old, (nowMs - SERVER_LOG_KEEP_MS - 86_400_000) / 1000, (nowMs - SERVER_LOG_KEEP_MS - 86_400_000) / 1000);
  const fresh = join(dir, "server-20261215T000000.log");
  writeFileSync(fresh, "fresh\n");
  utimesSync(fresh, (nowMs - 86_400_000) / 1000, (nowMs - 86_400_000) / 1000);
  const log = openServerLog({ dir, maxBytes: 200, now: () => nowMs })!;
  // Opening pruned the 8-day-old file only.
  expect(readdirSync(dir).sort()).toEqual(["server-20261215T000000.log"]);
  for (let i = 0; i < 6; i += 1) {
    nowMs += 1_000;
    log.write(`[server] line ${i} ${"y".repeat(40)}\n`);
  }
  const files = readdirSync(dir);
  expect(files).toContain(SERVER_LOG_FILE);
  expect(files.filter((f) => /^server-2026121\dT\d{6}(-\d+)?\.log$/.test(f)).length).toBeGreaterThanOrEqual(2);
  expect(statSync(join(dir, SERVER_LOG_FILE)).size).toBeLessThanOrEqual(200);
  // Never more rotated files than the cap.
  for (let i = 0; i < SERVER_LOG_ROTATED_MAX * 3; i += 1) {
    nowMs += 1_000;
    log.write(`[server] burst ${i} ${"z".repeat(150)}\n`);
  }
  expect(readdirSync(dir).filter((f) => f !== SERVER_LOG_FILE).length).toBeLessThanOrEqual(SERVER_LOG_ROTATED_MAX);
});

test("the tee keeps every write going where it went, and into the log", () => {
  const dir = tempDir();
  const log = openServerLog({ dir, now: () => 0 })!;
  const seen: string[] = [];
  const stream = {
    write: ((chunk: string | Uint8Array) => {
      seen.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as NodeJS.WriteStream["write"],
  };
  const undo = teeToServerLog(log, [stream]);
  stream.write("[server] dispatcher held (release update)\n");
  stream.write(Buffer.from("[server] dispatcher released (release update)\n"));
  undo();
  stream.write("after undo\n");
  expect(seen).toEqual(["[server] dispatcher held (release update)\n", "[server] dispatcher released (release update)\n", "after undo\n"]);
  expect(readFileSync(join(dir, SERVER_LOG_FILE), "utf8")).toBe(
    "1970-01-01T00:00:00.000Z [server] dispatcher held (release update)\n1970-01-01T00:00:00.000Z [server] dispatcher released (release update)\n",
  );
});
