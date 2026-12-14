import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { tapWriter } from "./acceptor.js";

/*
 * Flaky `phase-14-link › remote-clock-skew`: the test timed each `/hello` by when it polled the tap,
 * so hellos sent while it awaited the UI all read as one instant. The tap stamps each line with when
 * it crossed, so the gaps between hellos read the same however late the tap is read.
 */

const GAP_MS = 250;

test("tap lines carry when they crossed, not when they were read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-tap-"));
  try {
    const file = join(dir, "tap");
    const write = tapWriter(file);
    write("in", 1, Buffer.from("GET /hello HTTP/1.1\r\n\r\n"));
    await new Promise((r) => setTimeout(r, GAP_MS));
    write("in", 2, Buffer.from("GET /hello HTTP/1.1\r\n\r\n"));
    // Read once, well after both: the stamps still hold the gap.
    await new Promise((r) => setTimeout(r, GAP_MS));
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { dir: string; conn: number; at?: unknown; b64: string });
    expect(lines.map((l) => l.conn)).toEqual([1, 2]);
    const [first, second] = lines.map((l) => l.at);
    expect(typeof first).toBe("number");
    expect(typeof second).toBe("number");
    expect((second as number) - (first as number)).toBeGreaterThanOrEqual(GAP_MS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
