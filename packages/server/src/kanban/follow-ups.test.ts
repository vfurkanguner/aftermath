import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CardKind, FOLLOW_UPS_TASK_TITLE, type ReviewFinding, type ReviewReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import * as ScheduledStore from "../scheduled/store.js";
import { autoPullable, startStillAllowed } from "./dispatcher.js";
import {
  approveFindingsWrite,
  collectedIntoLine,
  followUpKey,
  followUpsBatchWrite,
  followUpSeenAgainLine,
  followUpsWrite,
  isFollowUpCard,
} from "./follow-ups.js";
import { NOT_FIXED_PREFIX, OUT_OF_SCOPE_PREFIX, polishFixRunLine } from "./pipeline.js";
import { rankAt } from "./ranks.js";
import { POLISH_FIX_INTRO, reviewFixRunPrompt } from "./prompt.js";
import { parseReviewInput } from "./review-tool.js";

/*
 * Review follow-ups (owner decision 2026-12-08): on 2026-12-07 four grouped follow-up cards' reviews
 * opened seven "Follow-ups: Follow-ups …" cards at once, each a full pipeline run of rate limit.
 * Each test names the failure it guards against.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "follow-ups-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

let seq = 0;
const makeCard = (p: { title: string; column?: "backlog" | "todo" | "review" | "done"; kind?: CardKind; autoRounds?: number }) =>
  Effect.gen(function* () {
    const ranks = yield* Cards.neighbours(projectId, p.column ?? "review");
    const id = `card-${++seq}`;
    yield* Cards.insert({
      id,
      projectId,
      column: p.column ?? "review",
      rank: rankAt(ranks, ranks.length),
      title: p.title,
      description: `About ${p.title}.`,
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
      ...(p.kind === undefined ? {} : { kind: p.kind }),
    });
    if (p.autoRounds !== undefined) yield* Cards.setAutoRounds(id, p.autoRounds);
    return Option.getOrThrow(yield* Cards.get(id));
  });
const get = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));
const lines = (id: string) => CardActivity.list(id, 50).pipe(Effect.map((rows) => rows.map((r) => r.text)));
const all = () => Cards.listByProject(projectId);

const MINOR: ReviewFinding = { file: "src/a.ts", line: 3, severity: "minor", text: "MINOR-NEW: the label is cut" };
const OLDER: ReviewFinding = { file: "src/old.ts", line: 9, severity: "nit", text: "NIT-OLD: an older typo", origin: "older" };
const approve = (findings: ReadonlyArray<ReviewFinding>): ReviewReport => ({ verdict: "approve", summary: "Fine.", findings });

test("0051 is the next migration after 0050", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0050_thread_move_follow_ups") + 1]).toBe("0051_follow_up_kinds");
});

// Failure: the review of a follow-up card opened "Follow-ups: Follow-ups …", an endless tail.
test("a follow-up card's review opens no new card, by kind or by a Follow-ups title", async () => {
  await boot(
    Effect.gen(function* () {
      const byKind = yield* makeCard({ title: "Follow-ups: Agent import", kind: "follow-up" });
      const byBatch = yield* makeCard({ title: "Follow-ups week 2026-12-07", kind: "follow-up-batch" });
      // Made by hand (or before kinds): the title alone says so.
      const byTitle = yield* makeCard({ title: "Follow-ups B: test harness" });
      expect([byKind, byBatch, byTitle].every(isFollowUpCard)).toBe(true);
      expect(isFollowUpCard({ kind: null, title: "Agent import" })).toBe(false);
      const before = (yield* all()).length;
      for (const card of [byKind, byBatch, byTitle]) {
        const outcome = yield* approveFindingsWrite(card, approve([MINOR, OLDER]), { canFix: true, autoRounds: 3 });
        expect(outcome.kind).toBe("own-fix");
        // Even called directly, the write refuses a follow-up card.
        expect(yield* followUpsWrite(card, [MINOR])).toBeNull();
      }
      expect((yield* all()).length).toBe(before);
      expect((yield* all()).some((c) => c.title.startsWith("Follow-ups: Follow-ups"))).toBe(false);
    }),
  );
});

// Failure: a follow-up card's own minor findings were sent to yet another card instead of fixed.
test("its in-scope minor findings go to its own fix run; older ones are recorded and dropped", async () => {
  await boot(
    Effect.gen(function* () {
      // The reviewer marks older code; a finding without origin is the change's own.
      const parsed = parseReviewInput({
        verdict: "approve",
        summary: "s",
        findings: JSON.stringify([
          { file: "src/a.ts", line: 3, severity: "minor", text: "MINOR-NEW: the label is cut" },
          { file: "src/old.ts", line: 9, severity: "nit", text: "NIT-OLD: an older typo", origin: "older" },
        ]),
      }) as ReviewReport;
      expect(parsed.findings.map((f) => f.origin ?? "introduced")).toEqual(["introduced", "older"]);
      expect(parseReviewInput({ verdict: "approve", summary: "s", findings: '[{"severity":"nit","text":"t","origin":"new"}]' })).toMatch(
        /origin must be one of introduced, older/,
      );

      const card = yield* makeCard({ title: "Follow-ups: Agent import", kind: "follow-up" });
      const outcome = yield* approveFindingsWrite(card, parsed, { canFix: true, autoRounds: 3 });
      expect(outcome).toEqual({ kind: "own-fix", report: { ...parsed, findings: [parsed.findings[0]] }, round: 1 });
      const text = yield* lines(card.id);
      expect(text.some((l) => l.startsWith(OUT_OF_SCOPE_PREFIX) && l.includes("src/old.ts:9") && l.includes("NIT-OLD"))).toBe(true);
      expect(text.some((l) => l.includes("MINOR-NEW"))).toBe(false);
      // The fix run is told these are its own findings, and the activity says so.
      if (outcome.kind !== "own-fix") throw new Error("own-fix expected");
      const prompt = reviewFixRunPrompt(outcome.report);
      expect(prompt.startsWith(POLISH_FIX_INTRO)).toBe(true);
      expect(prompt).toContain("MINOR-NEW");
      expect(prompt).not.toContain("NIT-OLD");
      expect(polishFixRunLine(1, 3)).toBe("Review approved with minor/nit findings in this change → fix run 1/3");

      // The round limit still applies: no round left, the card approves and records the rest.
      const spent = yield* makeCard({ title: "Follow-ups: Other", kind: "follow-up", autoRounds: 3 });
      expect(yield* approveFindingsWrite(spent, parsed, { canFix: true, autoRounds: 3 })).toEqual({ kind: "recorded" });
      const spentLines = yield* lines(spent.id);
      expect(spentLines.some((l) => l.startsWith(NOT_FIXED_PREFIX) && l.includes("MINOR-NEW"))).toBe(true);
      expect(spentLines.some((l) => l.startsWith(OUT_OF_SCOPE_PREFIX) && l.includes("NIT-OLD"))).toBe(true);
      // Pipeline off (or a background retry): nothing starts, the findings are recorded.
      const off = yield* makeCard({ title: "Follow-ups: Third", kind: "follow-up" });
      expect(yield* approveFindingsWrite(off, approve([MINOR]), { canFix: false, autoRounds: 3 })).toEqual({ kind: "recorded" });
      // Only older findings: nothing to fix.
      const olderOnly = yield* makeCard({ title: "Follow-ups: Fourth", kind: "follow-up" });
      expect(yield* approveFindingsWrite(olderOnly, approve([OLDER]), { canFix: true, autoRounds: 3 })).toEqual({ kind: "recorded" });
      expect(yield* approveFindingsWrite(olderOnly, approve([]), { canFix: true, autoRounds: 3 })).toEqual({ kind: "none" });
    }),
  );
});

// Failure: follow-up cards had no flag (only a title), and nothing ever collected them.
test("an ordinary card's follow-ups: a flagged Backlog card, and the weekly task seeded once", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Agent import" });
      const outcome = yield* approveFindingsWrite(card, approve([MINOR]), { canFix: true, autoRounds: 3 });
      if (outcome.kind !== "follow-up" || outcome.id === null) throw new Error("a follow-up card expected");
      const opened = yield* get(outcome.id);
      expect(opened).toMatchObject({ kind: "follow-up", column: "backlog", title: "Follow-ups: Agent import", dependsOn: [card.id] });
      expect(opened.followUpKeys).toEqual([followUpKey(MINOR)]);

      const tasks = yield* ScheduledStore.listTasks(projectId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        title: FOLLOW_UPS_TASK_TITLE,
        action: "follow-ups",
        trigger: "cron",
        cron: "0 9 * * 1",
        target: "card",
        cardColumn: "todo",
        enabled: true,
      });
      expect(tasks[0]?.nextRunAt).not.toBeNull();

      // The owner deletes it: a later follow-up card never brings it back.
      yield* ScheduledStore.deleteTask(tasks[0]!.id);
      const other = yield* makeCard({ title: "Second card" });
      yield* followUpsWrite(other, [{ severity: "nit", text: "NIT-ELSEWHERE" }]);
      expect(yield* ScheduledStore.listTasks(projectId)).toEqual([]);
    }),
  );
});

// Failure: the same finding, found by two reviews, became two follow-up cards.
test("dedupe: a finding (file + text) already open is added to that card, not opened again", async () => {
  await boot(
    Effect.gen(function* () {
      const first = yield* makeCard({ title: "Agent import" });
      const holderId = yield* followUpsWrite(first, [MINOR]);
      expect(holderId).not.toBeNull();
      const before = (yield* all()).length;

      // Another card's review: the same file and text (a different line, other spacing and case).
      const second = yield* makeCard({ title: "Session list" });
      const same: ReviewFinding = { file: "src/a.ts", line: 40, severity: "nit", text: "  minor-new:  the label   is cut " };
      expect(followUpKey(same)).toBe(followUpKey(MINOR));
      expect(yield* followUpsWrite(second, [same])).toBeNull();
      expect((yield* all()).length).toBe(before + 1); // only `second` itself
      expect(yield* lines(holderId!)).toContain(followUpSeenAgainLine("Session list", 1));

      // A finding in another file is not the same: it opens the second card's own follow-up card.
      const elsewhere: ReviewFinding = { ...MINOR, file: "src/b.ts" };
      const own = yield* followUpsWrite(second, [same, elsewhere]);
      expect(own).not.toBeNull();
      expect(own).not.toBe(holderId);
      const ownCard = yield* get(own!);
      expect(ownCard.description).toContain("src/b.ts");
      expect(ownCard.followUpKeys).toEqual([followUpKey(elsewhere)]);

      // Archived or Done follow-up cards are not open: the finding is opened again.
      yield* Cards.setAttention(holderId!, "cancelled", "archived");
      yield* Cards.setAttention(own!, "cancelled", "archived");
      const third = yield* makeCard({ title: "Third" });
      expect(yield* followUpsWrite(third, [same])).not.toBeNull();
    }),
  );
});

// Failure: follow-up cards piled up in the Backlog, one pipeline run each.
test("the weekly batch groups every open follow-up card into one To do card and archives them", async () => {
  await boot(
    Effect.gen(function* () {
      const a = yield* makeCard({ title: "Agent import" });
      const b = yield* makeCard({ title: "Session list", column: "done" });
      const fa = (yield* followUpsWrite(a, [MINOR]))!;
      const fb = (yield* followUpsWrite(b, [{ severity: "nit", text: "NIT-B" }]))!;
      // One the owner moved into To do is collected too; a running one is not.
      yield* Cards.move(fb, "todo", "a0").pipe(Effect.orDie);
      const busy = (yield* followUpsWrite(yield* makeCard({ title: "Busy" }), [{ severity: "nit", text: "NIT-BUSY" }]))!;
      // An ordinary Backlog card is never collected.
      const plain = yield* makeCard({ title: "Plain idea", column: "backlog" });

      const made = yield* followUpsBatchWrite({
        projectId,
        date: "2026-12-14",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
        createdByTask: { label: "scheduled task “Collect follow-ups”", runId: "run-1" },
        busy: (id) => id === busy,
      });
      expect(made?.collected).toBe(2);
      const batch = yield* get(made!.id);
      expect(batch).toMatchObject({ title: "Follow-ups week 2026-12-14", column: "todo", kind: "follow-up-batch", createdByTaskRun: "run-1" });
      // Each original under its own heading, its text as it was.
      expect(batch.description).toContain("## Follow-ups: Agent import");
      expect(batch.description).toContain("## Follow-ups: Session list");
      expect(batch.description).toContain("MINOR-NEW");
      expect(batch.description).toContain("NIT-B");
      expect(batch.description).not.toContain("NIT-BUSY");
      // It waits for what the originals waited on that is not Done (a, not b).
      expect(batch.dependsOn).toEqual([a.id]);
      expect(batch.followUpKeys).toEqual(expect.arrayContaining([followUpKey(MINOR), followUpKey({ text: "NIT-B" })]));

      for (const id of [fa, fb]) {
        const original = yield* get(id);
        expect(original).toMatchObject({ column: "backlog", attention: "cancelled", followUpOf: batch.id });
        expect(yield* lines(id)).toContain(collectedIntoLine("Follow-ups week 2026-12-14"));
      }
      expect((yield* get(busy)).attention).toBeNull();
      expect((yield* get(plain.id)).attention).toBeNull();
      // The weekly card is the follow-ups' card now: a finding it holds is not opened again.
      expect(yield* followUpsWrite(yield* makeCard({ title: "Again" }), [MINOR])).toBeNull();

      // Nothing left to collect (the busy one aside): no card.
      const again = yield* followUpsBatchWrite({
        projectId,
        date: "2026-12-21",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
        createdByTask: { label: "x", runId: "run-2" },
        busy: (id) => id === busy,
      });
      expect(again).toBeNull();
    }),
  );
});

// Failure: a follow-up card was auto-pulled from To do and ran a whole pipeline on its own.
test("follow-up cards are never auto-pulled; the weekly card is", () => {
  expect(autoPullable({ column: "todo", kind: "follow-up" })).toBe(false);
  expect(autoPullable({ column: "todo", kind: "follow-up-batch" })).toBe(true);
  expect(autoPullable({ column: "todo", kind: null })).toBe(true);
  expect(autoPullable({ column: "backlog", kind: null })).toBe(false);
  const base = {
    card: { id: "c", projectId: "p", column: "todo", attention: null, dependsOn: [], kind: "follow-up" as const },
    projectId: "p",
    pickedDependsOn: [],
    held: false,
    hasLiveRun: false,
    slotFree: true,
    autoPull: true,
    satisfied: () => true,
  };
  expect(startStillAllowed(base)).toBe(false);
  expect(startStillAllowed({ ...base, card: { ...base.card, kind: "follow-up-batch" as const } })).toBe(true);
});
