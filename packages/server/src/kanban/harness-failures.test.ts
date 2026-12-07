import { describe, expect, test } from "vite-plus/test";
import {
  classifyCheckFailure,
  classifySecretHits,
  HARNESS_REPEAT_LIMIT,
  harnessCardTitle,
  harnessCardWithEvidence,
  harnessStreak,
  mergeSandboxSkips,
  parseSandboxSkips,
  secretFixture,
} from "./harness-failures.js";

/** Harness-caused failures: every send-back classified from exit codes and error shapes. */

const check = (tail: string, exitCode: number | null = 1, timedOut = false) =>
  classifyCheckFailure({ label: "pnpm test", exitCode, tail, timedOut });

describe("a merge check's failure", () => {
  test("card: a real test failure (assertions, a failing build) is the card's", () => {
    expect(check(" FAIL  src/a.test.ts > adds\nAssertionError: expected 2 to be 3\n Tests  1 failed | 4 passed (5)")).toEqual({
      origin: "card",
    });
    expect(check("src/a.ts(3,1): error TS2304: Cannot find name 'x'.", 2)).toEqual({ origin: "card" });
    // A card's test reading a missing file is the card's, not a missing tool.
    expect(check("Error: ENOENT: no such file or directory, open 'fixtures/x.json'")).toEqual({ origin: "card" });
    // A card's own server refusing connections is the card's.
    expect(check("Error: connect ECONNREFUSED 127.0.0.1:5173")).toEqual({ origin: "card" });
  });

  test("harness: the check's own timeout", () => {
    expect(check("still running…", null, true)).toMatchObject({ origin: "harness", reason: "check-timeout" });
  });

  test("harness: a missing tool (exit 127, or the shell's 'not found')", () => {
    expect(check("sh: vp: command not found", 127)).toEqual({
      origin: "harness",
      reason: "missing-tool",
      detail: "sh: vp: command not found",
    });
    expect(check("", 127)).toMatchObject({ origin: "harness", reason: "missing-tool", detail: "pnpm test exited 127" });
    expect(check("sh: 1: pnpm: not found", 2)).toMatchObject({ reason: "missing-tool" });
  });

  test("harness: exec and spawn errors", () => {
    expect(check("sh: ./run.sh: Permission denied", 126)).toMatchObject({ origin: "harness", reason: "not-executable" });
    expect(check("Error: spawn /usr/bin/sandbox-exec ENOENT", null)).toMatchObject({ origin: "harness", reason: "spawn-error" });
  });

  test("harness: a sandbox denial (tests that cannot run in the merge-check sandbox)", () => {
    expect(check("Error: EPERM: operation not permitted, open '/Users/x/.npm/_cacache'")).toMatchObject({
      origin: "harness",
      reason: "sandbox-denied",
      detail: "Error: EPERM: operation not permitted, open '/Users/x/.npm/_cacache'",
    });
    expect(check("ps: Operation not permitted")).toMatchObject({ reason: "sandbox-denied" });
    expect(check("sandbox-exec: sandbox_apply: Operation not permitted")).toMatchObject({ reason: "sandbox-denied" });
    expect(check("Error: EACCES: permission denied, mkdir '/var/x'")).toMatchObject({ reason: "permission-denied" });
  });

  test("transient: the network", () => {
    expect(check("FetchError: request to https://registry.npmjs.org failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org")).toMatchObject({
      origin: "transient",
      reason: "network",
    });
    expect(check("Error: socket hang up")).toMatchObject({ origin: "transient" });
  });

  test("a failure the runner reported is the card's, even next to a harness-shaped line", () => {
    // The card's code writes to a file it made read-only: its own test fails with EACCES.
    expect(check(" FAIL  src/a.test.ts > writes\nError: EACCES: permission denied, open 'out/x'\n Tests  1 failed | 4 passed (5)")).toEqual({
      origin: "card",
    });
    // One assertion fails while another test prints an unrelated EPERM warning.
    expect(check("warn: EPERM: operation not permitted, utime '.cache'\nAssertionError: expected 2 to be 3")).toEqual({ origin: "card" });
    expect(check("Error: socket hang up\n  1 failing")).toEqual({ origin: "card" });
    // The card's code spawns a binary that does not exist: its test fails, a normal exit 1.
    expect(check(" FAIL  src/git.test.ts > runs\nError: spawn gitx ENOENT\n Tests  1 failed | 2 passed (3)")).toEqual({ origin: "card" });
    expect(check("AssertionError: expected 'sh: foo: command not found' to be ''\n Tests  1 failed")).toEqual({ origin: "card" });
    // With no runner failure the same lines are the harness's.
    expect(check("Error: spawn gitx ENOENT")).toMatchObject({ origin: "harness", reason: "spawn-error" });
    // A check that never ran is still the harness's, whatever the output.
    expect(check("sh: vp: command not found\n Tests  1 failed", 127)).toMatchObject({ origin: "harness", reason: "missing-tool" });
  });

  test("the raw reason is one line, clipped", () => {
    const long = `Error: EPERM ${"x".repeat(1000)}`;
    const out = check(long);
    expect(out.origin).toBe("harness");
    if (out.origin !== "card") expect(out.detail.length).toBeLessThanOrEqual(300);
  });
});

describe("the secret gate's hits", () => {
  test("card: a real secret, anywhere", () => {
    expect(classifySecretHits([{ file: "src/config.ts" }])).toEqual({ origin: "card", reason: "secret" });
    // One real hit among fixtures: still a real secret.
    expect(classifySecretHits([{ file: "src/a.test.ts", fixture: "fake" }, { file: "src/config.ts" }])).toEqual({
      origin: "card",
      reason: "secret",
    });
  });

  test("secret-in-test: every hit is a test fixture (a fake value, or built at runtime); it still blocks (class card)", () => {
    expect(classifySecretHits([{ file: "src/a.test.ts", fixture: "fake" }, { file: "e2e/b.spec.ts", fixture: "runtime" }])).toEqual({
      origin: "card",
      reason: "secret-in-test",
    });
  });

  test("harness: a gate tripping on generated output only", () => {
    expect(classifySecretHits([{ file: "e2e/artifacts/phase-1/trace.json" }])).toEqual({
      origin: "harness",
      reason: "gate-on-generated-output",
    });
  });

  test("a fixture is told by its value or by the line that builds it, in test files only", () => {
    const fake = `sk-ant-EXAMPLE${"a".repeat(20)}`;
    expect(secretFixture("src/a.test.ts", `const key = "${fake}";`, fake)).toBe("fake");
    // Assembled from parts so no line of this file carries a key-shaped literal.
    const real = ["sk", "ant", "Zq81LmN0pQr7sTuVwXyZ01234"].join("-");
    expect(secretFixture("src/a.test.ts", `const key = "${real}" + suffix;`, real)).toBe("runtime");
    expect(secretFixture("src/a.test.ts", `const key = "${real}";`, real)).toBeNull();
    expect(secretFixture("src/config.ts", `const key = "${fake}";`, fake)).toBeNull();
    // A provider's real test-mode key is a credential, not a fixture (built here so no line is key-shaped).
    const testMode = ["sk", "test", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    expect(secretFixture("src/a.test.ts", `const key = "${testMode}";`, testMode)).toBeNull();
  });
});

describe("the harness streak", () => {
  test("identical failures count up; at the limit the card stops; another reason starts over", () => {
    const first = harnessStreak({ lastKey: null, lastCount: 0, key: "pnpm test: sandbox-denied" });
    expect(first).toEqual({ count: 1, stop: false });
    const second = harnessStreak({ lastKey: "pnpm test: sandbox-denied", lastCount: 1, key: "pnpm test: sandbox-denied" });
    expect(second).toEqual({ count: HARNESS_REPEAT_LIMIT, stop: true });
    expect(harnessStreak({ lastKey: "pnpm test: sandbox-denied", lastCount: 1, key: "pnpm test: missing-tool" })).toEqual({
      count: 1,
      stop: false,
    });
  });

  test("the harness card is named by where and why; each stuck card's evidence is added once", () => {
    expect(harnessCardTitle("pnpm test", "sandbox-denied")).toBe("Harness: pnpm test — the sandbox denied the check");
    const body = "Stuck cards:\n- Card “a” (card-a), …";
    expect(harnessCardWithEvidence(body, "card-a", "- Card “a” (card-a)")).toBeNull();
    expect(harnessCardWithEvidence(body, "card-b", "- Card “b” (card-b)")).toBe(`${body}\n- Card “b” (card-b)`);
  });
});

describe("skipped tests in a merge check's output", () => {
  test("only the tests that said they skipped because of the sandbox count; the runner's own 'N skipped' does not", () => {
    const out = [
      "AFTERMATH_SKIPPED: a home with no git identity commits as the harness — the sandbox refuses xcodebuild",
      " ✓ src/git/worktree-commit.test.ts (9 tests | 1 skipped) 812ms",
      "packages/server test:       Tests  640 passed | 3 skipped (643)",
    ].join("\n");
    expect(parseSandboxSkips(out)).toEqual({
      count: 1,
      tests: [{ name: "a home with no git identity commits as the harness", reason: "the sandbox refuses xcodebuild" }],
    });
  });

  test("ANSI colours are ignored; nothing skipped is null", () => {
    expect(parseSandboxSkips("\u001b[33mAFTERMATH_SKIPPED: needs ps — setuid\u001b[39m")).toEqual({
      count: 1,
      tests: [{ name: "needs ps", reason: "setuid" }],
    });
    // Ordinary skips (`.skip`, `.todo`) are not the sandbox's.
    expect(parseSandboxSkips(" Tests  4 passed | 2 skipped (6)")).toBeNull();
    expect(parseSandboxSkips(" Tests  4 passed (4)")).toBeNull();
  });

  test("two checks' skips add up, names once", () => {
    const a = { count: 2, tests: [{ name: "x", reason: "r" }] };
    const b = { count: 1, tests: [{ name: "x", reason: "r" }] };
    expect(mergeSandboxSkips(a, b)).toEqual({ count: 3, tests: [{ name: "x", reason: "r" }] });
    expect(mergeSandboxSkips(null, b)).toBe(b);
  });
});
