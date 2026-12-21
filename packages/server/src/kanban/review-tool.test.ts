import { REVIEW_FINDINGS_MAX, REVIEW_SERVER_NAME, REVIEW_TEXT_MAX, REVIEW_TOOL_NAME } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import {
  ALREADY_SUBMITTED_COPY,
  NOT_LIVE_COPY,
  NOT_THIS_TURN_COPY,
  parseReviewInput,
  reviewToolServer,
  submitRefusal,
  VERDICT_APPROVE_EMPTY_DIFF,
  VERDICT_APPROVE_WITH_BLOCKERS,
  VERDICT_CHANGES_WITHOUT_BLOCKERS,
} from "./review-tool.js";

/** Kanban agent pipeline (Task 3): the review run's verdict tool. */

const refusedWith = (input: Record<string, unknown>) => {
  const got = parseReviewInput(input);
  expect(typeof got).toBe("string");
  expect((got as string).length).toBeGreaterThan(0);
};

test("parseReviewInput refuses what the agent must correct", () => {
  refusedWith({ verdict: "maybe", summary: "ok" });
  refusedWith({ summary: "ok" });
  refusedWith({ verdict: "approve", summary: "" });
  refusedWith({ verdict: "approve", summary: "   " });
  refusedWith({ verdict: "approve" });
  refusedWith({ verdict: "approve", summary: "x".repeat(REVIEW_TEXT_MAX + 1) });
  refusedWith({ verdict: "changes", summary: "s", findings: "[]" });
  refusedWith({ verdict: "changes", summary: "s", findings: "not json" });
  refusedWith({ verdict: "changes", summary: "s", findings: '{"text":"a"}' });
  refusedWith({ verdict: "changes", summary: "s", findings: '[{"severity":"major"}]' });
  refusedWith({ verdict: "changes", summary: "s", findings: '[{"severity":"huge","text":"a"}]' });
  refusedWith({ verdict: "changes", summary: "s", findings: '[{"severity":"major","text":"a","line":0}]' });
  refusedWith({ verdict: "changes", summary: "s", findings: '[{"severity":"major","text":"a","line":-3}]' });
  refusedWith({ verdict: "changes", summary: "s", findings: '[{"severity":"major","text":"a","line":1.5}]' });
  refusedWith({ verdict: "changes", summary: "s", findings: `[{"severity":"major","text":"${"y".repeat(REVIEW_TEXT_MAX + 1)}"}]` });
  const many = JSON.stringify(Array.from({ length: REVIEW_FINDINGS_MAX + 1 }, () => ({ severity: "nit", text: "n" })));
  refusedWith({ verdict: "changes", summary: "s", findings: many });
});

test("parseReviewInput accepts a verdict, with findings defaulting to none", () => {
  expect(parseReviewInput({ verdict: "approve", summary: "ok" })).toEqual({ verdict: "approve", summary: "ok", findings: [] });
  expect(parseReviewInput({ verdict: "approve", summary: "ok", findings: "[]" })).toEqual({
    verdict: "approve",
    summary: "ok",
    findings: [],
  });
  const exactly = JSON.stringify(Array.from({ length: REVIEW_FINDINGS_MAX }, () => ({ severity: "nit", text: "n" })));
  const full = parseReviewInput({ verdict: "approve", summary: "x".repeat(REVIEW_TEXT_MAX), findings: exactly });
  expect(typeof full).toBe("object");
  expect(
    parseReviewInput({
      verdict: "changes",
      summary: "s",
      findings: '[{"file":"src/app.ts","line":1,"severity":"major","text":"FINDING-ALPHA"}]',
    }),
  ).toEqual({
    verdict: "changes",
    summary: "s",
    findings: [{ file: "src/app.ts", line: 1, severity: "major", text: "FINDING-ALPHA" }],
  });
  // A scripted turn hands numbers as strings; a finding's unknown keys are dropped.
  expect(
    parseReviewInput({ verdict: "changes", summary: "s", findings: '[{"line":"7","severity":"major","text":"t","extra":1}]' }),
  ).toEqual({ verdict: "changes", summary: "s", findings: [{ line: 7, severity: "major", text: "t" }] });
});

// C0 §4: a verdict must agree with its findings. How it could fail: a reviewer approves while
// listing a blocker, and the pipeline moves the card on to Test as if nothing were wrong.
test("parseReviewInput refuses a verdict its findings contradict", () => {
  const one = (severity: string) => JSON.stringify([{ file: "a.ts", line: 1, severity, text: "t" }]);
  expect(parseReviewInput({ verdict: "approve", summary: "s", findings: one("blocker") })).toBe(VERDICT_APPROVE_WITH_BLOCKERS);
  expect(parseReviewInput({ verdict: "approve", summary: "s", findings: one("major") })).toBe(VERDICT_APPROVE_WITH_BLOCKERS);
  const mixed = JSON.stringify([
    { severity: "nit", text: "n" },
    { severity: "major", text: "m" },
  ]);
  expect(parseReviewInput({ verdict: "approve", summary: "s", findings: mixed })).toBe(VERDICT_APPROVE_WITH_BLOCKERS);
  // Minor and nit findings ride along with an approve.
  const light = JSON.stringify([
    { severity: "minor", text: "m" },
    { severity: "nit", text: "n" },
  ]);
  expect(parseReviewInput({ verdict: "approve", summary: "s", findings: light })).toEqual({
    verdict: "approve",
    summary: "s",
    findings: [
      { severity: "minor", text: "m" },
      { severity: "nit", text: "n" },
    ],
  });
  expect(parseReviewInput({ verdict: "changes", summary: "s", findings: "[]" })).toBe(VERDICT_CHANGES_WITHOUT_BLOCKERS);
  expect(parseReviewInput({ verdict: "changes", summary: "s" })).toBe(VERDICT_CHANGES_WITHOUT_BLOCKERS);
  // Review convergence: minor and nit findings alone never send a card back.
  expect(parseReviewInput({ verdict: "changes", summary: "s", findings: one("nit") })).toBe(VERDICT_CHANGES_WITHOUT_BLOCKERS);
  expect(parseReviewInput({ verdict: "changes", summary: "s", findings: light })).toBe(VERDICT_CHANGES_WITHOUT_BLOCKERS);
  expect(parseReviewInput({ verdict: "changes", summary: "s", findings: one("major") })).toEqual({
    verdict: "changes",
    summary: "s",
    findings: [{ file: "a.ts", line: 1, severity: "major", text: "t" }],
  });
  expect(VERDICT_APPROVE_WITH_BLOCKERS).toBe(
    "approve cannot leave a blocker or major finding open (a new one, or a previous one not fixed): use changes, or downgrade findings you accept.",
  );
  expect(VERDICT_CHANGES_WITHOUT_BLOCKERS).toBe(
    "changes needs an open blocker or major finding. With only minor and nit findings, approve: the harness puts the minor ones on a follow-up card and keeps the nits in the card's progress note.",
  );
  expect(VERDICT_APPROVE_EMPTY_DIFF).toBe("nothing to approve: the card has no changes since its base. If its work is already on main, name main's commit (its sha) in your summary and approve again.");
});

test("submitRefusal guards the first valid call of the run's own turn", () => {
  expect(submitRefusal({ live: true, sameTurn: true, submitted: false })).toBeNull();
  expect(submitRefusal({ live: true, sameTurn: true, submitted: true })).toBe(ALREADY_SUBMITTED_COPY);
  expect(submitRefusal({ live: false, sameTurn: true, submitted: false })).toBe(NOT_LIVE_COPY);
  expect(submitRefusal({ live: false, sameTurn: false, submitted: false })).toBe(NOT_LIVE_COPY);
  expect(submitRefusal({ live: true, sameTurn: false, submitted: false })).toBe(NOT_THIS_TURN_COPY);
  expect(submitRefusal({ live: false, sameTurn: false, submitted: true })).toBe(ALREADY_SUBMITTED_COPY);
  expect(submitRefusal({ live: true, sameTurn: false, submitted: true })).toBe(ALREADY_SUBMITTED_COPY);
  expect(submitRefusal({ live: false, sameTurn: true, submitted: true })).toBe(ALREADY_SUBMITTED_COPY);
  expect(ALREADY_SUBMITTED_COPY).toMatch(/already submitted/);
});

test("reviewToolServer: one tool, parse errors never reach submit", async () => {
  const got: unknown[] = [];
  const server = reviewToolServer((report) =>
    Effect.sync(() => {
      got.push(report);
      return { text: "ok", isError: false };
    }),
  );
  expect(server.name).toBe(REVIEW_SERVER_NAME);
  expect(server.tools.map((t) => t.name)).toEqual([REVIEW_TOOL_NAME]);
  const tool = server.tools[0]!;
  expect(tool.description).toMatch(/exactly once/);
  expect(tool.params.map((p) => [p.name, p.required])).toEqual([
    ["verdict", true],
    ["summary", true],
    ["findings", false],
    ["testInstructions", false],
    ["previous", false],
  ]);
  expect(tool.params[0]!.values).toEqual(["approve", "changes"]);
  const bad = await Effect.runPromise(tool.call({ verdict: "nope", summary: "s" }));
  expect(bad.isError).toBe(true);
  expect(got).toHaveLength(0);
  const good = await Effect.runPromise(tool.call({ verdict: "approve", summary: "s", findings: "[]" }));
  expect(good).toEqual({ text: "ok", isError: false });
  expect(got).toEqual([{ verdict: "approve", summary: "s", findings: [] }]);
});

/*
 * Review convergence: an anchored re-review checks each finding of the card's last `changes`
 * verdict. How it could fail: each round finds a different set of issues and never converges, or a
 * reviewer quietly drops an unfixed major (or downgrades it) and approves.
 */
const PRIOR = [
  { file: "src/a.ts", line: 3, severity: "major", text: "PRIOR-MAJOR" },
  { severity: "minor", text: "PRIOR-MINOR" },
] as const;
const prior = PRIOR.map((f) => ({ ...f }));

test("anchored re-review: every previous finding must be checked once", () => {
  const base = { verdict: "approve", summary: "s", findings: "[]" };
  // No check at all, one missing, one twice, out of range, a bad status: each refused.
  expect(parseReviewInput(base, prior)).toMatch(/previous must check every finding of the last review \(1 to 2\)/);
  expect(parseReviewInput({ ...base, previous: '[{"finding":1,"status":"fixed"}]' }, prior)).toMatch(/previous must check/);
  expect(
    parseReviewInput({ ...base, previous: '[{"finding":1,"status":"fixed"},{"finding":1,"status":"fixed"}]' }, prior),
  ).toMatch(/checked twice/);
  expect(parseReviewInput({ ...base, previous: '[{"finding":3,"status":"fixed"}]' }, prior)).toMatch(/from 1 to 2/);
  expect(
    parseReviewInput({ ...base, previous: '[{"finding":1,"status":"done"},{"finding":2,"status":"fixed"}]' }, prior),
  ).toMatch(/status must be one of fixed, not-fixed, no-longer-applies/);
  expect(parseReviewInput({ ...base, previous: "nope" }, prior)).toMatch(/previous must be a JSON array/);
  // A first review (no prior findings) ignores `previous`.
  expect(parseReviewInput({ ...base, previous: "nope" })).toEqual({ verdict: "approve", summary: "s", findings: [] });
});

test("anchored re-review: everything fixed approves and records the checks", () => {
  const got = parseReviewInput(
    {
      verdict: "approve",
      summary: "s",
      previous: '[{"finding":2,"status":"no-longer-applies","note":"file removed"},{"finding":"1","status":"fixed"}]',
    },
    prior,
  );
  expect(got).toEqual({
    verdict: "approve",
    summary: "s",
    findings: [],
    previous: [
      { finding: 1, status: "fixed" },
      { finding: 2, status: "no-longer-applies", note: "file removed" },
    ],
  });
});

test("anchored re-review: an unfixed major still blocks, with its stored severity", () => {
  const previous = '[{"finding":1,"status":"not-fixed"},{"finding":2,"status":"fixed"}]';
  // The reviewer cannot approve past it, nor downgrade it: the harness keeps the stored major.
  expect(parseReviewInput({ verdict: "approve", summary: "s", previous }, prior)).toBe(VERDICT_APPROVE_WITH_BLOCKERS);
  expect(parseReviewInput({ verdict: "changes", summary: "s", previous }, prior)).toEqual({
    verdict: "changes",
    summary: "s",
    findings: [{ file: "src/a.ts", line: 3, severity: "major", text: "PRIOR-MAJOR" }],
    previous: [
      { finding: 1, status: "not-fixed" },
      { finding: 2, status: "fixed" },
    ],
  });
});

test("anchored re-review: only minor left open (old or new) approves, carrying them", () => {
  const previous = '[{"finding":1,"status":"fixed"},{"finding":2,"status":"not-fixed"}]';
  const findings = '[{"severity":"nit","text":"NEW-NIT"}]';
  expect(parseReviewInput({ verdict: "changes", summary: "s", previous, findings }, prior)).toBe(
    VERDICT_CHANGES_WITHOUT_BLOCKERS,
  );
  expect(parseReviewInput({ verdict: "approve", summary: "s", previous, findings }, prior)).toEqual({
    verdict: "approve",
    summary: "s",
    findings: [
      { severity: "nit", text: "NEW-NIT" },
      { severity: "minor", text: "PRIOR-MINOR" },
    ],
    previous: [
      { finding: 1, status: "fixed" },
      { finding: 2, status: "not-fixed" },
    ],
  });
  // A new major anywhere still blocks.
  const major = '[{"severity":"major","text":"NEW-MAJOR"}]';
  expect(parseReviewInput({ verdict: "approve", summary: "s", previous, findings: major }, prior)).toBe(
    VERDICT_APPROVE_WITH_BLOCKERS,
  );
});

test("reviewToolServer passes the prior findings to the parse", async () => {
  const got: unknown[] = [];
  const server = reviewToolServer(
    (report) =>
      Effect.sync(() => {
        got.push(report);
        return { text: "ok", isError: false };
      }),
    prior,
  );
  const tool = server.tools[0]!;
  const missing = await Effect.runPromise(tool.call({ verdict: "approve", summary: "s" }));
  expect(missing.isError).toBe(true);
  expect(got).toHaveLength(0);
  const ok = await Effect.runPromise(
    tool.call({ verdict: "approve", summary: "s", previous: '[{"finding":1,"status":"fixed"},{"finding":2,"status":"fixed"}]' }),
  );
  expect(ok.isError).toBe(false);
  expect(got).toHaveLength(1);
});
