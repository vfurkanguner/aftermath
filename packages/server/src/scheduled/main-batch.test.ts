import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { batchDue, bisectMerges, bisectScope, MAIN_BATCH_INTERVAL_MS, type ProbeResult, probeResultOf } from "./main-batch.js";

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

// Review 2026-12-14: only merges are listed; a commit pushed straight to main between two of them
// was never probed, so the merge after it was named (and its card blamed) though main broke before.
test("bisection probes a named merge's first parent when it is not the commit known green", () => {
  const GREEN = "a".repeat(40);
  const D = "d".repeat(40);
  const M0 = { sha: "1".repeat(40), subject: "Merge 0", parent: GREEN };
  const M1 = { sha: "2".repeat(40), subject: "Merge 1", parent: D };
  const bisect = (red: ReadonlySet<string>) => {
    const probed: string[] = [];
    const result = Effect.runSync(
      bisectMerges(
        [M0, M1],
        (m) => Effect.sync((): ProbeResult => (probed.push(m.sha), red.has(m.sha) ? "red" : "green")),
        { start: GREEN },
      ),
    );
    return { result, probed };
  };
  // The direct commit D broke it: M1 is not named.
  const direct = bisect(new Set([D, M1.sha]));
  expect(direct.result.kind).toBe("unknown");
  if (direct.result.kind === "unknown") expect(direct.result.reason).toMatch(/already red at d{10}, before the merge 2{10}/);
  expect(direct.probed).toEqual([M1.sha, M0.sha, D]);
  // D green: M1 broke it.
  expect(bisect(new Set([M1.sha])).result).toMatchObject({ kind: "found", merge: M1, probes: 3 });
  // Parents line up (no direct commit): no extra probe.
  const lined = { ...M1, parent: M0.sha };
  const probed: string[] = [];
  const r = Effect.runSync(
    bisectMerges([M0, lined], (m) => Effect.sync((): ProbeResult => (probed.push(m.sha), m.sha === lined.sha ? "red" : "green")), { start: GREEN }),
  );
  expect(r).toMatchObject({ kind: "found", merge: lined, probes: 2 });
  // The oldest merge's parent is checked against the start.
  expect(
    Effect.runSync(bisectMerges([M1], (m) => Effect.succeed<ProbeResult>(m.sha === D || m.sha === M1.sha ? "red" : "green"), { start: GREEN })).kind,
  ).toBe("unknown");
});

// Review 2026-12-14: main stayed red (spec X, broken at M1) and a later merge M5 broke spec Y: the
// second bisection looked for X or Y over every merge since green and named M1 again.
test("a red batch after an earlier red one bisects only its new failing specs, over the merges after it", () => {
  const m = (c: string) => ({ sha: c.repeat(40), subject: `Merge ${c}` });
  const [M1, M2, M4, M5] = [m("1"), m("2"), m("4"), m("5")];
  const merges = [M5, M4, M2, M1]; // newest first
  const green = "a".repeat(40);
  const scope = bisectScope({
    merges,
    green,
    head: M5.sha,
    specs: ["e2e/x.spec.ts", "e2e/y.spec.ts"],
    previousRed: { sha: M2.sha, specs: ["x.spec.ts"] },
    max: 200,
  });
  expect(scope).toEqual({ merges: [M4, M5], start: M2.sha, specs: ["e2e/y.spec.ts"], truncated: false });
  // No new spec: every merge since green, every spec (the same culprit).
  const same = bisectScope({ merges, green, head: M5.sha, specs: ["x.spec.ts"], previousRed: { sha: M2.sha, specs: ["x.spec.ts"] }, max: 200 });
  expect(same).toEqual({ merges: [M1, M2, M4, M5], start: green, specs: ["x.spec.ts"], truncated: false });
  // The earlier red run is not among these merges (main was green since): every merge.
  expect(bisectScope({ merges, green, head: M5.sha, specs: ["y.spec.ts"], previousRed: { sha: "9".repeat(40), specs: [] }, max: 200 }).start).toBe(green);
  // A cut list.
  expect(bisectScope({ merges, green, head: M5.sha, specs: ["y.spec.ts"], previousRed: null, max: 3 })).toMatchObject({ merges: [M2, M4, M5], truncated: true });
});

test("review 2026-12-14: a batch that could not finish is retried after the interval, not at once when idle", () => {
  expect(batchDue({ ...base, lastAtMs: base.nowMs - MIN, lastErrored: true })).toBe(false);
  expect(batchDue({ ...base, lastAtMs: base.nowMs - 180 * MIN, lastErrored: true })).toBe(true);
});
