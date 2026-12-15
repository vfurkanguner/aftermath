import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-15 (Harness: agents report a command or tool is missing or broken): the dev Mac's power
 * log (`pmset -g log`) grew past the 256 MiB e2e/run.mjs buffered it into, the read failed with
 * ENOBUFS, and every run ended "the power log could not be read" (exit 1 with every test passed;
 * board-e2e: "e2e/run.mjs exited 1 though no test failed"). run.mjs now reads it as a stream
 * (e2e/helpers/power-log.mjs). This checks the sleep check run.mjs makes after this very run, on
 * this host's real log, and on a log larger than the old buffer.
 *
 * No app: the host's power log is the change.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface PowerLog {
  readonly PMSET: string;
  powerEventsSince(
    since: number,
    opts?: { readonly pmset?: string; readonly platform?: string },
  ): Promise<{ readonly check: "ok" | "unavailable" | "not-mac"; readonly events: ReadonlyArray<string> }>;
}
const loadPowerLog = async (): Promise<PowerLog> =>
  (await import(pathToFileURL(join(ROOT, "e2e/helpers/power-log.mjs")).href)) as PowerLog;

test.describe("the run's sleep check reads the power log", () => {
  test("this host's power log is read to its end, so a run with every test passed is not made invalid", async () => {
    test.skip(process.platform !== "darwin", "the power log check runs on macOS only");
    // `pmset -g log` alone took ~42 s on the dev Mac at 275 MB.
    test.setTimeout(5 * 60_000);
    const { powerEventsSince } = await loadPowerLog();
    const r = await powerEventsSince(Date.now() - 60 * 60_000);
    // "unavailable" is what made run.mjs exit 1 ("the power log could not be read").
    expect(r.check).toBe("ok");
    for (const e of r.events) expect(e).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4} (Sleep|DarkWake|Wake) /);
  });

  test("a power log larger than 256 MiB is read, and only the events since the run started count", async () => {
    test.setTimeout(2 * 60_000);
    const { powerEventsSince } = await loadPowerLog();
    const dir = mkdtempSync(join(tmpdir(), "e2e-power-log-"));
    try {
      const pmset = join(dir, "pmset");
      const filler = `2026-12-01 10:00:00 +0000 Assertions          \tPID 1(caffeinate) Created PreventUserIdleSystemSleep\n`;
      const tail = [
        "2026-12-15 07:59:00 +0000 Sleep               \tEntering Sleep state due to 'Idle Sleep'",
        "2026-12-15 08:01:00 +0000 Sleep               \tEntering Sleep state due to 'Idle Sleep'",
        "2026-12-15 08:02:00 +0000 Wake Requests       \t[*process=x]",
      ];
      writeFileSync(
        pmset,
        `#!${process.execPath}
const chunk = ${JSON.stringify(filler)}.repeat(4096);
let left = ${300 * 1024 * 1024};
const tail = ${JSON.stringify(tail.map((l) => `${l}\n`).join(""))};
function pump() {
  while (left > 0) {
    left -= chunk.length;
    if (!process.stdout.write(chunk)) return process.stdout.once("drain", pump);
  }
  process.stdout.write(tail, () => process.exit(0));
}
pump();
`,
      );
      chmodSync(pmset, 0o755);
      const r = await powerEventsSince(Date.parse("2026-12-15T08:00:00Z"), { pmset, platform: "darwin" });
      expect(r.check).toBe("ok");
      expect(r.events).toEqual(["2026-12-15 08:01:00 +0000 Sleep Entering Sleep state due to 'Idle Sleep'"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
