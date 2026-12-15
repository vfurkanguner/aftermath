// e2e/helpers/power-log.mjs: the sleep check e2e/run.mjs makes after a run, against a fake
// `pmset` (a node script printing a power log). Run: node --test e2e/helpers/power-log.test.mjs
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { powerEventsSince } from "./power-log.mjs";

const dir = mkdtempSync(join(tmpdir(), "power-log-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const pad = (n) => String(n).padStart(2, "0");
/** A `pmset -g log` line at `ms`, in UTC (`+0000`). */
const logLine = (ms, type, rest = "Entering Sleep state due to 'Idle Sleep'") => {
  const d = new Date(ms);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return `${date} ${time} +0000 ${type.padEnd(20)}\t${rest}`;
};

/** A fake pmset: prints `fillerBytes` of assertion lines, then `tail`, and exits with `code`. */
function fakePmset(name, { fillerBytes = 0, tail = [], code = 0 }) {
  const path = join(dir, name);
  const filler = `${logLine(0, "Assertions", "PID 1(caffeinate) Created PreventUserIdleSystemSleep \"caffeinate command-line tool\"")}\n`;
  writeFileSync(
    path,
    `#!${process.execPath}
const chunk = ${JSON.stringify(filler)}.repeat(4096);
let left = ${fillerBytes};
const tail = ${JSON.stringify(tail.map((l) => `${l}\n`).join(""))};
function pump() {
  while (left > 0) {
    left -= chunk.length;
    if (!process.stdout.write(chunk)) return process.stdout.once("drain", pump);
  }
  process.stdout.write(tail, () => process.exit(${code}));
}
pump();
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const since = Date.parse("2026-12-15T08:00:00Z");
const darwin = { platform: "darwin" };

test("reports the sleep and wake events since the run started, not earlier ones", async () => {
  const pmset = fakePmset("small", {
    tail: [logLine(since - 60_000, "Sleep"), logLine(since + 60_000, "Sleep"), logLine(since + 120_000, "DarkWake", "DarkWake from Deep Idle"), logLine(since + 180_000, "Wake Requests", "[*process=x]")],
  });
  const r = await powerEventsSince(since, { ...darwin, pmset });
  assert.equal(r.check, "ok");
  assert.equal(r.events.length, 2);
  assert.match(r.events[0], /^2026-12-15 08:01:00 \+0000 Sleep /);
  assert.match(r.events[1], /^2026-12-15 08:02:00 \+0000 DarkWake /);
});

// Harness 2026-12-15: the host's power log grew past 256 MiB (every e2e run's caffeinate adds
// assertion lines), spawnSync's maxBuffer gave ENOBUFS, and every Mac run ended "the power log
// could not be read" (run.mjs exit 1, board-e2e: "run.mjs exited 1 though no test failed").
test("reads a power log larger than 256 MiB to its end", { timeout: 120_000 }, async () => {
  const pmset = fakePmset("huge", { fillerBytes: 300 * 1024 * 1024, tail: [logLine(since + 60_000, "Sleep")] });
  const r = await powerEventsSince(since, { ...darwin, pmset });
  assert.equal(r.check, "ok");
  assert.equal(r.events.length, 1);
  assert.match(r.events[0], /^2026-12-15 08:01:00 \+0000 Sleep /);
});

test("a pmset that fails or is missing leaves the check unavailable", async () => {
  const failing = fakePmset("failing", { tail: [logLine(since + 60_000, "Sleep")], code: 3 });
  assert.deepEqual(await powerEventsSince(since, { ...darwin, pmset: failing }), { check: "unavailable", events: [] });
  assert.deepEqual(await powerEventsSince(since, { ...darwin, pmset: join(dir, "no-such-pmset") }), { check: "unavailable", events: [] });
});

test("off macOS there is no check", async () => {
  assert.deepEqual(await powerEventsSince(since, { platform: "linux" }), { check: "not-mac", events: [] });
});
