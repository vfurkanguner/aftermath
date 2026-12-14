import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { batchDue, bisectMerges, MAIN_BATCH_INTERVAL_MS, type ProbeResult, probeResultOf } from "./main-batch.js";

const MIN = 60_000;
const A = "a".repeat(40);
const H = "f".repeat(40);
const base = { head: H, lastSha: A, lastAtMs: 0, merges: 2, nowMs: 100 * MIN, testRunsQueued: 0 };

test("harness 2026-12-14: the busy queue's batch interval is 3 h by default", () => {
  expect(MAIN_BATCH_INTERVAL_MS).toBe(180 * MIN);
});

test("a batch is due after a merge, when 3 h passed (the queue busy) or no test run is queued", () => {
  // Idle: due at once.
  expect(batchDue({ ...base, lastAtMs: base.nowMs - MIN })).toBe(true);
  // Busy (the queue is never idle, harness 2026-12-14): still due once the interval passed.
  const now = 1_000 * MIN;
  expect(batchDue({ ...base, nowMs: now, lastAtMs: now - 179 * MIN, testRunsQueued: 2 })).toBe(false);
  expect(batchDue({ ...base, nowMs: now, lastAtMs: now - 180 * MIN, testRunsQueued: 2 })).toBe(true);
  // Never without a merge, never at the same head, never with no start recorded.
  expect(batchDue({ ...base, merges: 0 })).toBe(false);
  expect(batchDue({ ...base, head: A })).toBe(false);
  expect(batchDue({ ...base, lastSha: null })).toBe(false);
  // A run start unknown counts as long ago.
  expect(batchDue({ ...base, lastAtMs: null, testRunsQueued: 5 })).toBe(true);
  // A custom interval.
  expect(batchDue({ ...base, lastAtMs: base.nowMs - 10 * MIN, testRunsQueued: 1, intervalMs: 5 * MIN })).toBe(true);
});

const merges = (n: number) => Array.from({ length: n }, (_, i) => ({ sha: String(i).repeat(40).slice(0, 40), subject: `Merge ${i}` }));

/** Bisects `n` merges (oldest first) whose first red one is `firstRed`; returns the result and the probed indexes. */
const run = (n: number, firstRed: number, error: number | null = null) => {
  const ms = merges(n);
  const probed: number[] = [];
  const result = Effect.runSync(
    bisectMerges(ms, (m) =>
      Effect.sync((): ProbeResult => {
        const i = ms.indexOf(m);
        probed.push(i);
        if (i === error) return "error";
        return i >= firstRed ? "red" : "green";
      }),
    ),
  );
  return { result, probed, ms };
};

test("bisection confirms the newest merge, then names the first red one, in at most 1 + ⌈log2 n⌉ probes", () => {
  for (const n of [1, 2, 3, 5, 8, 13]) {
    for (let firstRed = 0; firstRed < n; firstRed++) {
      const { result, probed, ms } = run(n, firstRed);
      expect(result).toMatchObject({ kind: "found", merge: ms[firstRed] });
      expect(probed.length).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(n)));
      // The newest merge first, once.
      expect(probed[0]).toBe(n - 1);
      expect(probed.filter((i) => i === n - 1)).toHaveLength(1);
    }
  }
});

test("review: the failure not reproduced at the newest merge (a flake, a test the probe left out) blames no one", () => {
  // Every probe green: before, the newest merge was named without a probe.
  const { result, probed } = run(8, Number.POSITIVE_INFINITY);
  expect(result.kind).toBe("unknown");
  if (result.kind === "unknown") expect(result.reason).toMatch(/pass at the newest merge/);
  expect(probed).toEqual([7]);
  // One merge: confirmed by its probe, else unknown.
  expect(run(1, 0)).toMatchObject({ result: { kind: "found", probes: 1 }, probed: [0] });
  expect(run(1, 1).result.kind).toBe("unknown");
  expect(Effect.runSync(bisectMerges([], () => Effect.succeed<ProbeResult>("red")))).toMatchObject({ kind: "unknown", probes: 0 });
});

test("review: a cut merge list (more than git's cap since green) is not bisected: its oldest is not known green", () => {
  let probes = 0;
  const result = Effect.runSync(
    bisectMerges(merges(5), () => Effect.sync((): ProbeResult => (probes++, "red")), { truncated: true }),
  );
  expect(result).toMatchObject({ kind: "unknown", probes: 0 });
  if (result.kind === "unknown") expect(result.reason).toMatch(/more than 5 merges since main was last green/);
  expect(probes).toBe(0);
});

test("a probe that cannot finish stops the bisection: the culprit is not guessed", () => {
  const { result } = run(8, 5, 3);
  expect(result.kind).toBe("unknown");
  if (result.kind === "unknown") expect(result.reason).toMatch(/could not finish/);
  expect(run(8, 5, 7).result.kind).toBe("unknown");
});

test("a probe is red only when one of the batch's failing specs fails in it", () => {
  const failed = (names: string[], omitted = 0) => ({ kind: "failed" as const, failures: names.map((name) => ({ name })), failuresOmitted: omitted });
  const specs = ["e2e/badges.spec.ts"];
  expect(probeResultOf({ kind: "passed" }, specs)).toBe("green");
  expect(probeResultOf({ kind: "error" }, specs)).toBe("error");
  expect(probeResultOf(failed(["badges.spec.ts › board › shows"]), specs)).toBe("red");
  expect(probeResultOf(failed(["e2e/badges.spec.ts › shows"]), specs)).toBe("red");
  // Only the merge's own affected tests failed: not the batch's failure.
  expect(probeResultOf(failed(["phase-2.spec.ts › sends"]), specs)).toBe("green");
  // Failures left out of the list: cannot tell.
  expect(probeResultOf(failed(["phase-2.spec.ts › sends"], 3), specs)).toBe("error");
});
