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
import { archiveWrite } from "./engine.js";
import {
  alsoSeenLine,
  approveFindingsWrite,
  archiveClearedLine,
  batchSection,
  collectedIntoLine,
  followUpKey,
  followUpsBatchWrite,
  followUpsDedupedLine,
  followUpSeenAgainLine,
  followUpsWrite,
  isFollowUpCard,
  lightRecordedLine,
  notCollectedLine,
  seedFollowUpsTasksAtBoot,
} from "./follow-ups.js";
import {
  followUpsLine,
  NOT_FIXED_PREFIX,
  notFixedCauseOf,
  notFixedLine,
  OUT_OF_SCOPE_PREFIX,
  outOfScopeLine,
  polishFixRunLine,
  priorFindingsOf,
  reviewAnchorOf,
  reviewFixLine,
} from "./pipeline.js";
import { rankAt } from "./ranks.js";
import { FOLLOW_UP_VERDICT_POLICY, POLISH_FIX_INTRO, reviewFixRunPrompt, reviewPrompt } from "./prompt.js";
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
const OLDER: ReviewFinding = { file: "src/old.ts", line: 9, severity: "minor", text: "MINOR-OLD: an older typo", origin: "older" };
const approve = (findings: ReadonlyArray<ReviewFinding>): ReviewReport => ({ verdict: "approve", summary: "Fine.", findings });

test("0053 is the next migration after 0052", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0052_test_flakes") + 1]).toBe("0053_follow_up_kinds");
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
        const outcome = yield* approveFindingsWrite(card, approve([MINOR, OLDER]), { blockedBy: null, autoRounds: 3 });
        expect(outcome.kind).toBe("own-fix");
        // Even called directly, the write refuses a follow-up card.
        expect(yield* followUpsWrite(card, [MINOR])).toBeNull();
      }
      expect((yield* all()).length).toBe(before);
      expect((yield* all()).some((c) => c.title.startsWith("Follow-ups: Follow-ups"))).toBe(false);
    }),
  );
});

// Risk policy: a light change's minor and nit findings opened a follow-up card, a whole pipeline
// run for a copy fix's nits.
test("a light card's approve records its findings on it and opens no follow-up card", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Fix README typo" });
      const before = (yield* all()).length;
      const outcome = yield* approveFindingsWrite(card, approve([MINOR]), { blockedBy: null, autoRounds: 3, light: true });
      expect(outcome.kind).toBe("recorded");
      expect((yield* all()).length).toBe(before);
      expect(yield* lines(card.id)).toContain(lightRecordedLine(MINOR));
      // Not light: the follow-up card as before.
      const other = yield* makeCard({ title: "Engine change" });
      expect((yield* approveFindingsWrite(other, approve([MINOR]), { blockedBy: null, autoRounds: 3 })).kind).toBe("follow-up");
    }),
  );
});

test("risk policy: the level and the owner's raise are stored on the card", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Docs" });
      expect(card.risk).toBeNull();
      expect(card.riskRaised).toBeNull();
      yield* Cards.setRisk(card.id, JSON.stringify({ level: "light", reasons: ["docs only: README.md"], ownerApproval: false }));
      yield* Cards.setRiskRaised(card.id, "strict");
      const after = yield* get(card.id);
      expect(after.risk).toContain("docs only");
      expect(after.riskRaised).toBe("strict");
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
          { file: "src/old.ts", line: 9, severity: "minor", text: "MINOR-OLD: an older typo", origin: "older" },
        ]),
      }) as ReviewReport;
      expect(parsed.findings.map((f) => f.origin ?? "introduced")).toEqual(["introduced", "older"]);
      expect(parseReviewInput({ verdict: "approve", summary: "s", findings: '[{"severity":"nit","text":"t","origin":"new"}]' })).toMatch(
        /origin must be one of introduced, older/,
      );

      const card = yield* makeCard({ title: "Follow-ups: Agent import", kind: "follow-up" });
      const outcome = yield* approveFindingsWrite(card, parsed, { blockedBy: null, autoRounds: 3 });
      expect(outcome).toEqual({ kind: "own-fix", report: { ...parsed, findings: [parsed.findings[0]] }, round: 1 });
      const text = yield* lines(card.id);
      expect(text.some((l) => l.startsWith(OUT_OF_SCOPE_PREFIX) && l.includes("src/old.ts:9") && l.includes("MINOR-OLD"))).toBe(true);
      expect(text.some((l) => l.includes("MINOR-NEW"))).toBe(false);
      // The fix run is told these are its own findings, and the activity says so.
      if (outcome.kind !== "own-fix") throw new Error("own-fix expected");
      const prompt = reviewFixRunPrompt(outcome.report);
      expect(prompt.startsWith(POLISH_FIX_INTRO)).toBe(true);
      expect(prompt).toContain("MINOR-NEW");
      expect(prompt).not.toContain("MINOR-OLD");
      expect(polishFixRunLine(1, 3)).toBe("Review approved with minor/nit findings in this change → fix run 1/3");
      // The engine's activity line for the step: the polish line for an approve, else the usual one.
      expect(reviewFixLine(outcome.report, 1, 3)).toBe(polishFixRunLine(1, 3));
      expect(reviewFixLine({ ...outcome.report, verdict: "changes" }, 1, 3)).toBe("Review requested changes → fix run 1/3");

      // Review finding 3: the re-review after the polish round is anchored on exactly those
      // findings (never the older one), so it checks them instead of finding them anew.
      const last = { runId: "r", threadId: null, report: parsed, fingerprint: { head: "h".repeat(40), treeSha256: "t".repeat(64) } };
      const anchor = reviewAnchorOf(last, true);
      expect(priorFindingsOf(anchor)).toEqual([parsed.findings[0]]);
      const anchored = reviewPrompt({ title: card.title, description: "" }, "c".repeat(40), anchor, true);
      expect(anchored).toContain("that review approved but left minor and nit findings in this change");
      expect(anchored).toContain("First check each previous finding");
      expect(anchored).toContain("MINOR-NEW");
      expect(anchored).not.toContain("MINOR-OLD");
      // An ordinary card's approve never anchors (its findings went to a follow-up card).
      expect(reviewAnchorOf(last, false)).toBeNull();
      expect(reviewAnchorOf({ ...last, report: approve([OLDER]) }, true)).toBeNull();
      // Review finding 5: a follow-up card's reviewer is told where its findings go.
      expect(anchored).toContain(FOLLOW_UP_VERDICT_POLICY);
      expect(anchored).not.toContain("the harness puts the minor ones on a follow-up card");
      expect(reviewPrompt({ title: "Agent import", description: "" }, "c".repeat(40))).toContain("the harness puts the minor ones on a follow-up card");

      // The round limit still applies: no round left, the card approves and records the rest.
      const spent = yield* makeCard({ title: "Follow-ups: Other", kind: "follow-up", autoRounds: 3 });
      expect(yield* approveFindingsWrite(spent, parsed, { blockedBy: null, autoRounds: 3 })).toEqual({ kind: "recorded" });
      const spentLines = yield* lines(spent.id);
      expect(spentLines.some((l) => l.startsWith(NOT_FIXED_PREFIX) && l.includes("MINOR-NEW"))).toBe(true);
      expect(spentLines.some((l) => l.startsWith(OUT_OF_SCOPE_PREFIX) && l.includes("MINOR-OLD"))).toBe(true);
      // Pipeline off (or a background retry): nothing starts, the findings are recorded.
      const off = yield* makeCard({ title: "Follow-ups: Third", kind: "follow-up" });
      expect(yield* approveFindingsWrite(off, approve([MINOR]), { blockedBy: "pipeline-off", autoRounds: 3 })).toEqual({ kind: "recorded" });
      // Only older findings: nothing to fix.
      const olderOnly = yield* makeCard({ title: "Follow-ups: Fourth", kind: "follow-up" });
      expect(yield* approveFindingsWrite(olderOnly, approve([OLDER]), { blockedBy: null, autoRounds: 3 })).toEqual({ kind: "recorded" });
      expect(yield* approveFindingsWrite(olderOnly, approve([]), { blockedBy: null, autoRounds: 3 })).toEqual({ kind: "none" });
    }),
  );
});

// Failure: follow-up cards had no flag (only a title), and nothing ever collected them.
test("an ordinary card's follow-ups: a flagged Backlog card, and the weekly task seeded once", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Agent import" });
      const outcome = yield* approveFindingsWrite(card, approve([MINOR]), { blockedBy: null, autoRounds: 3 });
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
// Review finding (2026-12-08): the weekly card took the originals' dependencies, so one archived or
// stuck source card held the whole week's batch back forever; a started-then-stopped follow-up card
// was never collected.
test("the weekly batch groups every settled follow-up card into one To do card and archives them", async () => {
  await boot(
    Effect.gen(function* () {
      const batchOf = (date: string, runId: string, busy?: string) =>
        followUpsBatchWrite({
          projectId,
          date,
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          createdByTask: { label: "scheduled task “Collect follow-ups”", runId },
          busy: (id) => id === busy,
        });
      const moveTo = (id: string, column: "backlog" | "todo" | "done") =>
        Effect.gen(function* () {
          const ranks = yield* Cards.neighbours(projectId, column);
          yield* Cards.move(id, column, rankAt(ranks, ranks.length)).pipe(Effect.orDie);
        });
      // Source still in Review: its follow-up waits for a later week (only it).
      const a = yield* makeCard({ title: "Agent import" });
      // Source Done; its follow-up was moved into To do by the owner.
      const b = yield* makeCard({ title: "Session list", column: "done" });
      // Source archived: it will never land, so its follow-up is collected (and adds no wait).
      const x = yield* makeCard({ title: "Abandoned idea" });
      const fa = (yield* followUpsWrite(a, [MINOR]))!;
      const fb = (yield* followUpsWrite(b, [{ severity: "nit", text: "NIT-B" }]))!;
      const fx = (yield* followUpsWrite(x, [{ severity: "nit", text: "NIT-X" }]))!;
      yield* moveTo(x.id, "backlog");
      yield* Cards.setAttention(x.id, "cancelled", "archived");
      yield* moveTo(fb, "todo");
      // Started from the group, then stopped: back in Backlog with an attention; collected.
      const s = yield* makeCard({ title: "Stopped source", column: "done" });
      const fs = (yield* followUpsWrite(s, [{ severity: "nit", text: "NIT-S" }]))!;
      yield* Cards.setAttention(fs, "interrupted", null);
      // A running one is not collected.
      const busy = (yield* followUpsWrite(yield* makeCard({ title: "Busy", column: "done" }), [{ severity: "nit", text: "NIT-BUSY" }]))!;
      // An ordinary Backlog card is never collected.
      const plain = yield* makeCard({ title: "Plain idea", column: "backlog" });

      const made = yield* batchOf("2026-12-14", "run-1", busy);
      expect(made?.collected).toBe(3);
      const batch = yield* get(made!.id);
      expect(batch).toMatchObject({ title: "Follow-ups week 2026-12-14", column: "todo", kind: "follow-up-batch", createdByTaskRun: "run-1" });
      // Each original under its own heading, its text as it was.
      expect(batch.description).toContain("## Follow-ups: Session list");
      expect(batch.description).toContain("## Follow-ups: Abandoned idea");
      expect(batch.description).toContain("## Follow-ups: Stopped source");
      expect(batch.description).not.toContain("MINOR-NEW");
      expect(batch.description).not.toContain("NIT-BUSY");
      // Every source is settled: the weekly card waits on nothing, so it is pulled.
      expect(batch.dependsOn).toEqual([]);
      expect(batch.followUpKeys).toEqual(expect.arrayContaining([followUpKey({ text: "NIT-B" }), followUpKey({ text: "NIT-X" })]));

      for (const id of [fb, fx, fs]) {
        const original = yield* get(id);
        expect(original).toMatchObject({ column: "backlog", attention: "cancelled", followUpOf: batch.id });
        expect(yield* lines(id)).toContain(collectedIntoLine("Follow-ups week 2026-12-14"));
      }
      expect((yield* get(fa)).attention).toBeNull();
      expect((yield* get(busy)).attention).toBeNull();
      expect((yield* get(plain.id)).attention).toBeNull();
      // The weekly card is the follow-ups' card now: a finding it holds is not opened again.
      expect(yield* followUpsWrite(yield* makeCard({ title: "Again" }), [{ severity: "nit", text: "NIT-B" }])).toBeNull();

      // Next week, the source in Review still is: nothing to collect.
      expect(yield* batchOf("2026-12-21", "run-2", busy)).toBeNull();
      // Once it is Done, its follow-up is collected the week after.
      yield* moveTo(a.id, "done");
      const later = yield* batchOf("2026-12-28", "run-3", busy);
      expect(later?.collected).toBe(1);
      expect((yield* get(later!.id)).description).toContain("MINOR-NEW");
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

// Follow-ups G, finding 4: "Follow-upsell banner" counted as a follow-up card by its title.
test("the title fallback needs the word Follow-ups, not a prefix of another word", () => {
  for (const title of ["Follow-ups", "Follow-ups: X", "Follow-ups B: harness", "  Follow-ups week 2026-12-14"]) {
    expect(isFollowUpCard({ kind: null, title })).toBe(true);
  }
  for (const title of ["Follow-upsell banner", "Follow-up: one", "My Follow-ups"]) {
    expect(isFollowUpCard({ kind: null, title })).toBe(false);
  }
});

// Follow-ups G: migration 0053 flagged old "Follow-ups: …" cards but no weekly task existed, so
// nothing ever collected them; appending to an existing card did not seed either.
test("the weekly task is seeded at boot for open follow-up cards, and by an append", async () => {
  await boot(
    Effect.gen(function* () {
      // A legacy card (flagged by the migration), no task yet.
      yield* makeCard({ title: "Follow-ups: Legacy", column: "todo", kind: "follow-up" });
      expect(yield* ScheduledStore.listTasks(projectId)).toEqual([]);
      expect(yield* seedFollowUpsTasksAtBoot(Date.now(), "UTC")).toEqual([projectId]);
      expect((yield* ScheduledStore.listTasks(projectId)).map((t) => t.action)).toEqual(["follow-ups"]);
      // Seeded once: the owner deleted it, the next boot does not bring it back.
      yield* ScheduledStore.deleteTask((yield* ScheduledStore.listTasks(projectId))[0]!.id);
      expect(yield* seedFollowUpsTasksAtBoot(Date.now(), "UTC")).toEqual([]);
      expect(yield* ScheduledStore.listTasks(projectId)).toEqual([]);
    }),
  );
  await boot(
    Effect.gen(function* () {
      // An archived follow-up card alone asks for no task.
      const archived = yield* makeCard({ title: "Follow-ups: Gone", column: "backlog", kind: "follow-up" });
      yield* Cards.setAttention(archived.id, "cancelled", "archived");
      expect(yield* seedFollowUpsTasksAtBoot(Date.now(), "UTC")).toEqual([]);
      // A legacy card "Follow-ups: Agent import" exists; its source's next approve appends to it.
      const source = yield* makeCard({ title: "Agent import" });
      const legacy = yield* makeCard({ title: "Follow-ups: Agent import", column: "backlog", kind: "follow-up" });
      expect(yield* followUpsWrite(source, [MINOR])).toBe(legacy.id);
      expect((yield* ScheduledStore.listTasks(projectId)).map((t) => t.action)).toEqual(["follow-ups"]);
    }),
  );
});

// Follow-ups G: dedupe only wrote an activity line, which the weekly batch never copies; a partial
// dedupe said nothing on the reviewed card.
test("dedupe puts the finding as seen again into the holder's description; a partial one is told", async () => {
  await boot(
    Effect.gen(function* () {
      const first = yield* makeCard({ title: "Agent import" });
      const holderId = (yield* followUpsWrite(first, [MINOR]))!;
      const second = yield* makeCard({ title: "Session list" });
      const same: ReviewFinding = { ...MINOR, line: 40 };
      const other: ReviewFinding = { severity: "nit", text: "NIT-OTHER" };
      const own = yield* followUpsWrite(second, [same, other]);
      expect(own).not.toBeNull();
      const holder = yield* get(holderId);
      expect(holder.description).toContain(alsoSeenLine(second, same));
      expect(holder.description).toContain("src/a.ts:40");
      const secondLines = yield* lines(second.id);
      expect(secondLines).toContain(followUpsDedupedLine(1));
      expect(secondLines).toContain(followUpsLine(1));

      // The holder is the card's own follow-up card: the note and the new section both stay.
      const third: ReviewFinding = { severity: "nit", text: "NIT-THIRD" };
      expect(yield* followUpsWrite(second, [{ ...other, line: 7 }, third])).toBe(own);
      const ownCard = yield* get(own!);
      expect(ownCard.description).toContain(alsoSeenLine(second, { ...other, line: 7 }));
      expect(ownCard.description).toContain("NIT-THIRD");
    }),
  );
});

// Follow-ups G: 'Not fixed, no automatic round left' was written when a retry, the pipeline being
// off or the card leaving Review blocked the fix; an older finding was recorded again each round.
test("not-fixed lines name the actual cause; an older finding is recorded once", async () => {
  expect(notFixedCauseOf({ mayTouchCard: true, retry: false, autoPipeline: true })).toBeNull();
  expect(notFixedCauseOf({ mayTouchCard: false, retry: true, autoPipeline: false })).toBe("left-review");
  expect(notFixedCauseOf({ mayTouchCard: true, retry: true, autoPipeline: false })).toBe("retry");
  expect(notFixedCauseOf({ mayTouchCard: true, retry: false, autoPipeline: false })).toBe("pipeline-off");
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Follow-ups: Retry", kind: "follow-up" });
      expect(yield* approveFindingsWrite(card, approve([MINOR, OLDER]), { blockedBy: "retry", autoRounds: 3 })).toEqual({
        kind: "recorded",
      });
      yield* approveFindingsWrite(card, approve([OLDER]), { blockedBy: null, autoRounds: 3 });
      const text = yield* lines(card.id);
      expect(text).toContain(notFixedLine(MINOR, "retry"));
      expect(text.some((l) => l.startsWith(NOT_FIXED_PREFIX))).toBe(false);
      expect(text.filter((l) => l === outOfScopeLine(OLDER))).toHaveLength(1);
    }),
  );
});

// Follow-ups G: a follow-up card skipped for an unsettled source said nothing; a stopped card's
// branch and flag were lost; a collected card restored from Archived was collected again.
test("the weekly batch: skipped cards say why, a started card's branch and flag are kept, a restored one is ordinary", async () => {
  await boot(
    Effect.gen(function* () {
      const batchOf = (date: string, runId: string) =>
        followUpsBatchWrite({
          projectId,
          date,
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          createdByTask: { label: "scheduled task “Collect follow-ups”", runId },
        });
      const pending = yield* makeCard({ title: "Still in review" });
      const fp = (yield* followUpsWrite(pending, [{ severity: "nit", text: "NIT-P" }]))!;
      const s = yield* makeCard({ title: "Stopped source", column: "done" });
      const fs = (yield* followUpsWrite(s, [{ severity: "nit", text: "NIT-S" }]))!;
      yield* Cards.setSlug(fs, "follow-ups-stopped-source");
      yield* Cards.setAttention(fs, "interrupted", "Stopped by the owner");

      const made = (yield* batchOf("2026-12-14", "run-1"))!;
      expect(made).toMatchObject({ collected: 1, skipped: 1 });
      expect(yield* lines(fp)).toContain(notCollectedLine([{ title: "Still in review", column: "review" }]));
      const batch = yield* get(made.id);
      expect(batch.description).toContain("branch aftermath/follow-ups-stopped-source");
      expect(batchSection({ id: "x", title: "T", description: "d", slug: null })).not.toContain("branch");
      expect(yield* lines(fs)).toContain(archiveClearedLine({ attention: "interrupted", lastError: "Stopped by the owner" })!);

      // The owner restores the collected card: an ordinary Backlog card, never collected again.
      expect(yield* archiveWrite(fs, false)).toBe("restored");
      expect(yield* get(fs)).toMatchObject({ kind: null, followUpOf: null, followUpKeys: [], attention: null });
      yield* Cards.setAttention(pending.id, null, null);
      const ranks = yield* Cards.neighbours(projectId, "done");
      yield* Cards.move(pending.id, "done", rankAt(ranks, ranks.length)).pipe(Effect.orDie);
      const next = (yield* batchOf("2026-12-21", "run-2"))!;
      expect(next).toMatchObject({ collected: 1, skipped: 0 });
      expect((yield* get(next.id)).description).not.toContain("NIT-S");
    }),
  );
});
