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
  const full = parseReviewInput({ verdict: "changes", summary: "x".repeat(REVIEW_TEXT_MAX), findings: exactly });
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
    parseReviewInput({ verdict: "changes", summary: "s", findings: '[{"line":"7","severity":"nit","text":"t","extra":1}]' }),
  ).toEqual({ verdict: "changes", summary: "s", findings: [{ line: 7, severity: "nit", text: "t" }] });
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
  ]);
  expect(tool.params[0]!.values).toEqual(["approve", "changes"]);
  const bad = await Effect.runPromise(tool.call({ verdict: "nope", summary: "s" }));
  expect(bad.isError).toBe(true);
  expect(got).toHaveLength(0);
  const good = await Effect.runPromise(tool.call({ verdict: "approve", summary: "s", findings: "[]" }));
  expect(good).toEqual({ text: "ok", isError: false });
  expect(got).toEqual([{ verdict: "approve", summary: "s", findings: [] }]);
});
