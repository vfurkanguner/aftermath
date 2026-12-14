import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_PROGRESS_MAX, type ReviewFinding, type ReviewReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import { boardMetrics } from "../db/card-metrics.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Outcomes from "../db/outcomes.js";
import * as Projects from "../db/projects.js";
import { buildBoardReport } from "./board-report.js";
import { approveFindingsWrite } from "./follow-ups.js";
import { type MainRedInput, mainRedWrite } from "./main-red.js";
import {
  culpritsOf,
  type FindingRow,
  findingCounts,
  type MainRedEvent,
  OUTCOME_FINDINGS_JSON,
  OUTCOME_SKIPPED_REASON,
  outcomeLines,
  outcomeMetrics,
  parseOutcomeInput,
} from "./outcomes.js";
import { followUpsLine, NITS_NOTE_HEADING, nitsNotedLine, noteWithNits } from "./pipeline.js";
import { PRECISION_POLICY, reviewPrompt, VERDICT_POLICY } from "./prompt.js";
import { rankAt } from "./ranks.js";

/*
 * 2026-12-12 (review precision and outcome metrics): in 3 days reviews left ~120 minor/nit findings
 * and 62 follow-up cards, 46 archived unworked, and the board measured only its process. Each test
 * names the failure it guards against.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "outcomes-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

let seq = 0;
const makeCard = (title: string, column: "review" | "done" = "review") =>
  Effect.gen(function* () {
    const ranks = yield* Cards.neighbours(projectId, column);
    const id = `card-${++seq}`;
    yield* Cards.insert({
      id,
      projectId,
      column,
      rank: rankAt(ranks, ranks.length),
      title,
      description: `About ${title}.`,
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    return Option.getOrThrow(yield* Cards.get(id));
  });
const lines = (id: string) => CardActivity.list(id, 50).pipe(Effect.map((rows) => rows.map((r) => r.text)));

const MINOR: ReviewFinding = { file: "src/a.ts", line: 3, severity: "minor", text: "MINOR-ONE: the label is cut" };
const NIT: ReviewFinding = { file: "src/a.ts", line: 9, severity: "nit", text: "NIT-ONE: trailing space" };
const approve = (findings: ReadonlyArray<ReviewFinding>): ReviewReport => ({ verdict: "approve", summary: "Fine.", findings });

const row = (p: Partial<FindingRow> & Pick<FindingRow, "severity">): FindingRow => ({
  id: `f${Math.random().toString(16).slice(2, 10)}`,
  route: "follow-up",
  at: "2026-12-12T10:00:00.000Z",
  outcome: null,
  ...p,
});
const event = (p: Partial<MainRedEvent>): MainRedEvent => ({
  at: "2026-12-12T03:00:00.000Z",
  source: "nightly",
  sha: "a".repeat(40),
  opened: false,
  cardTitle: null,
  culprits: [],
  ...p,
});
const T = (iso: string) => Date.parse(iso);

// Failure: nits opened follow-up cards nobody worked (46 of 62 archived).
test("an approve's nits stay in the card's progress note; only its minor findings open a follow-up card", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard("Agent import");
      yield* Cards.setProgress(card.id, "Done: the importer. Next: the docs.");
      const outcome = yield* approveFindingsWrite(card, approve([MINOR, NIT]), { blockedBy: null, autoRounds: 3 });
      if (outcome.kind !== "follow-up" || outcome.id === null) throw new Error("a follow-up card expected");
      const followUp = Option.getOrThrow(yield* Cards.get(outcome.id));
      expect(followUp.description).toContain("MINOR-ONE");
      expect(followUp.description).not.toContain("NIT-ONE");
      expect(followUp.description).toContain("board_finding_outcome");

      // The nit is in the note, under its heading, after what the runs wrote.
      const note = yield* Cards.progress(card.id);
      expect(note).toBe(`Done: the importer. Next: the docs.\n\n${NITS_NOTE_HEADING}\n- (nit) src/a.ts:9: NIT-ONE: trailing space`);
      const text = yield* lines(card.id);
      expect(text).toContain(nitsNotedLine(1));
      expect(text).toContain(followUpsLine(1));

      // Both are counted: the minor on its follow-up card, the nit in the note.
      const rows = yield* Outcomes.listFindings(projectId);
      expect(rows.map((r) => [r.severity, r.route]).sort()).toEqual([
        ["minor", "follow-up"],
        ["nit", "note"],
      ]);
      // The follow-up card quotes the minor's id: its turn records the outcome by it.
      const minorRow = rows.find((r) => r.severity === "minor")!;
      expect(followUp.description).toContain(`id ${minorRow.id}`);
      const held = yield* Outcomes.findingsById(projectId, [minorRow.id, "f00000000"]);
      expect(held).toEqual([{ id: minorRow.id, key: followUp.followUpKeys[0], holderCardId: followUp.id }]);
      yield* Outcomes.setFindingOutcome({ id: minorRow.id, outcome: "fixed", reason: null, cardId: followUp.id });
      expect((yield* Outcomes.listFindings(projectId)).find((r) => r.id === minorRow.id)?.outcome).toBe("fixed");

      // Nits only: no follow-up card at all; the same nit again is not written twice.
      const other = yield* makeCard("Second card");
      expect(yield* approveFindingsWrite(other, approve([NIT]), { blockedBy: null, autoRounds: 3 })).toEqual({ kind: "none" });
      expect(yield* approveFindingsWrite(other, approve([NIT]), { blockedBy: null, autoRounds: 3 })).toEqual({ kind: "none" });
      expect((yield* Cards.progress(other.id))?.match(/NIT-ONE/g)).toHaveLength(1);
      // ...nor counted twice: one `note` row for it (the first card's own nit row stays its own).
      expect((yield* Outcomes.listFindings(projectId)).filter((r) => r.route === "note")).toHaveLength(2);
      expect((yield* Cards.listByProject(projectId)).filter((c) => c.kind === "follow-up")).toHaveLength(1);
    }),
  );
});

// Failure: a long note pushed past its limit, or a nit repeated on each approve.
test("noteWithNits keeps the note within its limit and adds a line once", () => {
  expect(noteWithNits(null, [NIT], CARD_PROGRESS_MAX)).toBe(`${NITS_NOTE_HEADING}\n- (nit) src/a.ts:9: NIT-ONE: trailing space`);
  const once = noteWithNits(null, [NIT], CARD_PROGRESS_MAX)!;
  expect(noteWithNits(once, [NIT], CARD_PROGRESS_MAX)).toBeNull();
  const second: ReviewFinding = { severity: "nit", text: "NIT-TWO" };
  expect(noteWithNits(once, [second], CARD_PROGRESS_MAX)).toBe(`${once}\n- (nit) NIT-TWO`);
  // Full: nothing added, the note untouched.
  expect(noteWithNits("x".repeat(CARD_PROGRESS_MAX - 5), [NIT], CARD_PROGRESS_MAX)).toBeNull();
});

// Failure: Metrics could not tell which findings led to a change, per severity.
test("findingCounts: per severity, raised, routed and the share that led to a change", () => {
  const counts = findingCounts([
    row({ severity: "minor", outcome: "fixed" }),
    row({ severity: "minor", outcome: "fixed" }),
    row({ severity: "minor", outcome: "skipped" }),
    row({ severity: "minor" }),
    row({ severity: "nit", route: "note" }),
  ]);
  expect(counts.map((c) => c.severity)).toEqual(["blocker", "major", "minor", "nit"]);
  expect(counts.find((c) => c.severity === "minor")).toEqual({
    severity: "minor",
    raised: 4,
    followUp: 4,
    note: 0,
    fixed: 2,
    skipped: 1,
    ledToChangePct: 66.67,
  });
  expect(counts.find((c) => c.severity === "nit")).toEqual({
    severity: "nit",
    raised: 1,
    followUp: 0,
    note: 1,
    fixed: 0,
    skipped: 0,
    ledToChangePct: null,
  });
});

// Failure: the board measured process only, never what broke after a merge.
test("outcomeMetrics: red events and reverts in the window, culprits as fix-forwards, a revert wins", () => {
  const since = T("2026-12-11T00:00:00.000Z");
  const until = T("2026-12-12T23:00:00.000Z");
  const o = outcomeMetrics({
    since,
    until,
    findings: [row({ severity: "minor", at: "2026-12-10T00:00:00.000Z" }), row({ severity: "minor", outcome: "fixed" })],
    events: [
      event({ opened: true, cardTitle: "main is red: e2e/a.spec.ts", culprits: [{ cardId: "c1", title: "One" }, { cardId: "c2", title: "Two" }] }),
      event({ source: "merge-check", sha: "b".repeat(40), at: "2026-12-12T05:00:00.000Z", culprits: [{ cardId: "c1", title: "One" }] }),
      event({ source: "merge-check", sha: "c".repeat(40), at: "2026-12-12T06:00:00.000Z" }),
      // Before the window: left out.
      event({ sha: "d".repeat(40), at: "2026-12-01T00:00:00.000Z", opened: true, culprits: [{ cardId: "c9", title: "Old" }] }),
    ],
    cards: [
      { cardId: "c2", title: "Two", reverted: true, revertedAt: "2026-12-12T08:00:00.000Z" },
      { cardId: "c3", title: "Three", reverted: true, revertedAt: "2026-12-01T08:00:00.000Z" },
    ],
  });
  expect(o.mainRedNightly).toBe(1);
  expect(o.mainRedMergeCheck).toBe(2);
  expect(o.mainRedCards).toBe(1);
  expect(o.traced).toBe(2);
  // The nightly's two culprits are suspects only; the merge check's one culprit is a fix-forward.
  expect(o.brokeLater).toEqual([
    { cardId: "c2", title: "Two", why: "reverted" },
    { cardId: "c1", title: "One", why: "fix-forward", by: `the merge check at ${"b".repeat(10)}` },
  ]);
  expect(o.findings.find((f) => f.severity === "minor")).toMatchObject({ raised: 1, fixed: 1, ledToChangePct: 100 });

  const text = outcomeLines(o);
  expect(text[0]).toBe("Main red after a merge: 3 (nightly 1, merge check 2); 1 “main is red” card opened; 2 of 3 traced to a merged card.");
  expect(text[1]).toBe(`Broke later: “Two” (reverted), “One” (fix-forward, the merge check at ${"b".repeat(10)}).`);
  // A red night with several merges since green lists none of them as fix-forwards.
  const suspects = outcomeMetrics({
    since,
    until,
    findings: [],
    events: [event({ culprits: [{ cardId: "c1", title: "One" }, { cardId: "c2", title: "Two" }] })],
    cards: [],
  });
  expect(suspects.brokeLater).toEqual([]);
  expect(suspects.traced).toBe(1);
  expect(text[2]).toBe("Review findings: minor 1 (1 to follow-ups; 1 fixed, 0 skipped: 100% led to a change).");
  // Nothing happened: nothing said.
  expect(outcomeLines(outcomeMetrics({ since, until, findings: [], events: [], cards: [] }))).toEqual([]);
});

test("card fields: bug cards of the window, traced to the merges that caused them when known", () => {
  const since = T("2026-12-11T00:00:00.000Z");
  const until = T("2026-12-12T23:00:00.000Z");
  const o = outcomeMetrics({
    since,
    until,
    findings: [],
    events: [event({ opened: true, mainRedCardId: "red", cardTitle: "main is red", culprits: [{ cardId: "c1", title: "One" }] })],
    cards: [
      { cardId: "red", title: "main is red", reverted: false, revertedAt: null, type: "bug", createdAt: "2026-12-12T01:00:00.000Z" },
      { cardId: "b2", title: "Owner's bug", reverted: false, revertedAt: null, type: "bug", createdAt: "2026-12-12T02:00:00.000Z" },
      { cardId: "old", title: "Old bug", reverted: false, revertedAt: null, type: "bug", createdAt: "2026-12-01T02:00:00.000Z" },
      { cardId: "f", title: "Feature", reverted: false, revertedAt: null, type: "feature", createdAt: "2026-12-12T02:00:00.000Z" },
    ],
  });
  expect(o.bugs).toEqual([
    { cardId: "red", title: "main is red", causedBy: [{ cardId: "c1", title: "One" }] },
    { cardId: "b2", title: "Owner's bug", causedBy: [] },
  ]);
  expect(outcomeLines(o)).toContain("Bugs: 2 bug cards, 1 traced to the merge that caused it: “main is red” ← “One”.");
});

test("card fields: a revert's fix card is a bug traced to the reverted card", () => {
  const o = outcomeMetrics({
    since: T("2026-12-11T00:00:00.000Z"),
    until: T("2026-12-12T23:00:00.000Z"),
    findings: [],
    events: [],
    cards: [
      { cardId: "r", title: "Login", reverted: true, revertedAt: "2026-12-12T01:00:00.000Z", type: "feature", createdAt: "2026-12-10T00:00:00.000Z" },
      { cardId: "fix", title: "Fix: Login", reverted: false, revertedAt: null, type: "bug", createdAt: "2026-12-12T01:00:01.000Z" },
      // Made before the revert: not its fix card.
      { cardId: "early", title: "Fix: Login", reverted: false, revertedAt: null, type: "bug", createdAt: "2026-12-11T01:00:00.000Z" },
    ],
  });
  expect(o.bugs).toEqual([
    { cardId: "fix", title: "Fix: Login", causedBy: [{ cardId: "r", title: "Login" }] },
    { cardId: "early", title: "Fix: Login", causedBy: [] },
  ]);
});

test("culpritsOf: the merged cards whose merge commit is among the merges", () => {
  const cards = [
    { id: "c1", title: "One", mergedSha: "1".repeat(40) },
    { id: "c2", title: "Two", mergedSha: null },
    { id: "c3", title: "Three", mergedSha: "3".repeat(40) },
  ];
  expect(culpritsOf(["3".repeat(40), "9".repeat(40)], cards)).toEqual([{ cardId: "c3", title: "Three" }]);
  expect(culpritsOf([], cards)).toEqual([]);
});

// Failure: an outcome recorded with no reason, or a malformed call recorded half of it.
test("parseOutcomeInput: a JSON array of fixed / skipped-with-reason entries", () => {
  expect(parseOutcomeInput('[{"id":"f1","outcome":"fixed"},{"id":"f2","outcome":"skipped","reason":" not worth it "}]')).toEqual({
    entries: [
      { id: "f1", outcome: "fixed", reason: null },
      { id: "f2", outcome: "skipped", reason: "not worth it" },
    ],
  });
  expect(parseOutcomeInput([{ id: "f1", outcome: "skipped" }])).toEqual({ refused: OUTCOME_SKIPPED_REASON });
  expect(parseOutcomeInput("not json")).toEqual({ refused: OUTCOME_FINDINGS_JSON });
  expect(parseOutcomeInput([])).toEqual({ refused: OUTCOME_FINDINGS_JSON });
  expect(parseOutcomeInput([{ id: "f1", outcome: "done" }])).toEqual({ refused: OUTCOME_FINDINGS_JSON });
});

const night = (p: Partial<MainRedInput>): MainRedInput => ({
  projectId,
  sha: "a".repeat(40),
  branch: "main",
  lastGreen: "0".repeat(40),
  merges: [],
  failures: [{ name: "e2e/a.spec.ts › fails", message: "boom" }],
  failuresOmitted: 0,
  reportPath: null,
  at: new Date().toISOString(),
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "claude-default",
  createdByTask: { label: "scheduled task “Nightly”", runId: "run-1" },
  ...p,
});

// Failure: a red nightly was never traced to the merge that broke main.
test("a red night is recorded once per main commit, traced to the merged cards since the last green run", async () => {
  await boot(
    Effect.gen(function* () {
      const culprit = yield* makeCard("Breaks main", "done");
      yield* Cards.setMerge(culprit.id, { state: "merged", reason: null, mergedSha: "1".repeat(40) });
      const innocent = yield* makeCard("Merged long ago", "done");
      yield* Cards.setMerge(innocent.id, { state: "merged", reason: null, mergedSha: "2".repeat(40) });

      const out = yield* mainRedWrite(night({ merges: [{ sha: "1".repeat(40), subject: "Merge aftermath/breaks-main" }] }));
      expect(out?.opened).toBe(true);
      // The next night, still red at the same commit: the same event.
      yield* mainRedWrite(night({ merges: [{ sha: "1".repeat(40), subject: "Merge aftermath/breaks-main" }] }));
      const events = yield* Outcomes.listMainRed(projectId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ source: "nightly", opened: true, culprits: [{ cardId: culprit.id, title: "Breaks main" }] });
      expect(events[0]?.cardTitle).toBe("main is red: e2e/a.spec.ts");

      // A merge check that fails on main alone: its own event at main's commit.
      yield* Outcomes.recordMainRed({
        projectId,
        source: "merge-check",
        sha: "2".repeat(40),
        mainRedCardId: null,
        cardTitle: null,
        opened: false,
        culprits: culpritsOf(["2".repeat(40)], yield* Outcomes.mergedCards(projectId)),
      });

      // Metrics: both red events, both merged cards broke later, linked from the panel.
      const m = yield* boardMetrics(projectId, Date.now() - 86_400_000);
      const o = m.aggregates.outcomes!;
      expect(o.mainRedNightly).toBe(1);
      expect(o.mainRedMergeCheck).toBe(1);
      expect(o.mainRedCards).toBe(1);
      expect(o.traced).toBe(2);
      expect(o.brokeLater.map((c) => [c.cardId, c.why])).toEqual([
        [culprit.id, "fix-forward"],
        [innocent.id, "fix-forward"],
      ]);
      expect(m.aggregates.behind.brokeLater).toEqual([culprit.id, innocent.id]);

      // The daily report says it too.
      const report = buildBoardReport({
        id: "r1",
        projectId,
        sinceMs: Date.now() - 86_400_000,
        nowMs: Date.now(),
        cards: m.cards,
        stuck: [],
        rateLimit: { pauses: 0, pausedMs: 0 },
        costUsd: 0,
        outcomes: o,
      });
      expect(report.outcomes).toEqual(o);
      expect(report.text).toContain("Main red after a merge: 2 (nightly 1, merge check 1)");
      expect(report.text).toContain("“Breaks main” (fix-forward, main is red: e2e/a.spec.ts)");
    }),
  );
});

// The reviewer's wording, checked against the data: only the low severities were noisy.
test("the reviewer is told to report fewer, more useful findings, and where minor and nit ones go", () => {
  const prompt = reviewPrompt({ title: "T", description: "" }, "c".repeat(40));
  expect(prompt).toContain(PRECISION_POLICY);
  expect(prompt).toContain(VERDICT_POLICY);
  expect(VERDICT_POLICY).toContain("keeps the nits in this card's progress note");
});
