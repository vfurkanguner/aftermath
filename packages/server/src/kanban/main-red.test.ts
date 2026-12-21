import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { SqlClient as Sql } from "effect/sql";
import {
  holdMainRedWhenAutoPullOff,
  MAIN_RED_AUTO_PULL_OFF,
  MAIN_RED_PREFIX,
  type MainRedFromCardsInput,
  mainRedCardsLine,
  mainRedFromCardsWrite,
  type MainRedInput,
  mainRedWrite,
  openMainRedTitle,
  releaseMainRedAutoPullHold,
} from "./main-red.js";
import { pickNext } from "./dispatcher.js";
import { BOARD_WHY, heldByNightly, mainRedHoldReason } from "./merge-queue.js";

/*
 * Review of 2026-12-10: the nightly's "main is red" card is found by who made it (a scheduled run,
 * with the nightly's opening line), never by its title: a renamed one is still updated, and an
 * owner's card whose title happens to start with "main is red: " is left alone.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: (projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "main-red-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      return yield* body(projectId);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const night = (projectId: string, runId: string, spec: string): MainRedInput => ({
  projectId,
  sha: "a".repeat(40),
  branch: "main",
  lastGreen: null,
  merges: [],
  failures: [{ name: `${spec} › fails`, message: "boom" }],
  failuresOmitted: 0,
  reportPath: null,
  at: "2026-12-10T03:00:00Z",
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "claude-default",
  createdByTask: { label: "scheduled task “Nightly”", runId },
});

test("a renamed red card is still the one updated; an owner's card titled like one is never touched", async () => {
  await boot((projectId) =>
    Effect.gen(function* () {
      // The owner's own card, in To do, whose title starts with the prefix.
      const own = yield* Cards.insert({
        id: "owner-card",
        projectId,
        column: "todo",
        rank: "a0",
        title: `${MAIN_RED_PREFIX}my notes`,
        description: "mine",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      const first = yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts"));
      expect(first).toMatchObject({ opened: true });
      expect(first!.id).not.toBe(own.id);
      // The owner renames the nightly's card.
      yield* Cards.update(first!.id, { title: "Fix badges on main" });
      const second = yield* mainRedWrite(night(projectId, "run-2", "e2e/b.spec.ts"));
      expect(second).toEqual({ id: first!.id, opened: false });
      const mine = Option.getOrThrow(yield* Cards.get(own.id));
      expect(mine).toMatchObject({ title: `${MAIN_RED_PREFIX}my notes`, description: "mine", attention: null });
      expect((yield* Cards.listByProject(projectId)).length).toBe(2);
    }),
  );
});

// Harness 2026-12-14 (step 3): the same test failed the same way on two or more cards within a few
// hours, and it fails on main too: one "main is red" card (opened, then updated, never a second).
const card = (projectId: string, id: string, title: string) =>
  Cards.insert({ id, projectId, column: "test", rank: id, title, description: "", agent: "claude", model: "m", permissionMode: "auto", accountId: "a" });

const testRunWith = (cardId: string, runId: string, endedAt: string, failures: ReadonlyArray<{ name: string; message: string }>, preExisting = false) =>
  Effect.gen(function* () {
    yield* CardRuns.insert({ id: runId, cardId, kind: "test", state: "failed", fromColumn: "test", fromRank: null, titleSnapshot: "t", descriptionSnapshot: "", contentRev: 0 });
    yield* CardRuns.setTestReport(runId, {
      passed: 0,
      failed: preExisting ? 0 : failures.length,
      durationMs: 1,
      failures: preExisting ? [] : failures,
      ...(preExisting ? { preExisting: failures } : {}),
    });
    const sql = yield* Sql.SqlClient;
    yield* sql`UPDATE card_runs SET ended_at = ${endedAt} WHERE id = ${runId}`;
  });

test("the same failure on other cards within the window: found once per card, same message only (main's prefix ignored)", async () => {
  const found = await boot((projectId) =>
    Effect.gen(function* () {
      yield* card(projectId, "c1", "Machine picker");
      yield* card(projectId, "c2", "UI 14");
      yield* card(projectId, "c3", "Onboarding");
      yield* card(projectId, "c4", "Old one");
      const name = "phase-10-audit.spec.ts › ui-audit";
      yield* testRunWith("c2", "r2a", "2026-12-14T06:00:00.000Z", [{ name, message: "content clipped (1227 > 1124)" }]);
      yield* testRunWith("c2", "r2b", "2026-12-14T06:30:00.000Z", [{ name, message: "content clipped (1227 > 1124)" }]);
      // Already judged red on main there: listed as pre-existing, with main's prefix.
      yield* testRunWith("c3", "r3", "2026-12-14T06:10:00.000Z", [{ name, message: "Also fails on main at abcdef1. content clipped (1227 > 1124)" }], true);
      // Another message, and one outside the window.
      yield* testRunWith("c1", "r1", "2026-12-14T06:20:00.000Z", [{ name, message: "something else" }]);
      yield* testRunWith("c4", "r4", "2026-12-14T01:00:00.000Z", [{ name, message: "content clipped (1227 > 1124)" }]);
      return yield* CardRuns.cardsWithSameFailure({ projectId, exceptCardId: "c1", name, message: "content clipped (1227 > 1124)", sinceIso: "2026-12-14T04:00:00.000Z" });
    }),
  );
  expect(found).toEqual([
    { cardId: "c2", title: "UI 14" },
    { cardId: "c3", title: "Onboarding" },
  ]);
});

const fromCards = (projectId: string, name = "phase-10-audit.spec.ts › ui-audit"): MainRedFromCardsInput => ({
  projectId,
  sha: "b".repeat(40),
  failures: [{ name, message: "content clipped (1227 > 1124)" }],
  cards: [
    { id: "card-machine-picker", title: "Machine picker" },
    { id: "card-ui-14", title: "UI 14" },
  ],
  at: "2026-12-14T07:00:00Z",
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "claude-default",
  label: "the board (red on main on 2 cards)",
});

test("red on main on two cards: one main is red card naming the test and the cards; a later sighting updates it", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const input = (_runId: string) => fromCards(projectId);
      const first = yield* mainRedFromCardsWrite(input("run-1"));
      const second = yield* mainRedFromCardsWrite(input("run-2"));
      const cards = (yield* Cards.listByProject(projectId)).filter((c) => c.title.startsWith(MAIN_RED_PREFIX));
      const lines = first === null ? [] : (yield* CardActivity.list(first.id, 50)).map((a) => a.text);
      return { first, second, cards, lines };
    }),
  );
  expect(got.first?.opened).toBe(true);
  expect(got.second).toEqual({ id: got.first?.id, opened: false });
  expect(got.cards).toHaveLength(1);
  expect(got.cards[0]!.title).toBe(`${MAIN_RED_PREFIX}phase-10-audit.spec.ts`);
  expect(got.cards[0]!.description).toContain("- Machine picker");
  expect(got.cards[0]!.description).toContain("- UI 14");
  expect(got.cards[0]!.attention).toBeNull();
  expect(got.lines).toContain(mainRedCardsLine(1, "b".repeat(40), 2));
});

// Review 2026-12-14 (follow-ups): the board's card stores no scheduled run, and a merge held for it
// says the board saw main red, never the nightly.
test("the board's main is red card: no scheduled run id, and a hold names the board", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const made = yield* mainRedFromCardsWrite(fromCards(projectId));
      const row = Option.getOrThrow(yield* Cards.get(made!.id));
      return { row, title: yield* openMainRedTitle(projectId, "another-card"), own: yield* openMainRedTitle(projectId, made!.id) };
    }),
  );
  expect(got.row.createdByTaskRun).toBeNull();
  expect(got.row.createdByLabel).toBe("the board (red on main on 2 cards)");
  expect(got.title).toBe(`${BOARD_WHY}${MAIN_RED_PREFIX}phase-10-audit.spec.ts`);
  expect(heldByNightly(mainRedHoldReason("c".repeat(40), got.title!))).toBe(true);
  expect(got.own).toBeNull();
});

test("an open nightly card is never rewritten by a sighting on cards: only an activity line", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const nightly = yield* mainRedWrite({
        ...night(projectId, "run-1", "phase-10-audit.spec.ts"),
        failures: [
          { name: "phase-10-audit.spec.ts › ui-audit", message: "boom" },
          { name: "b.spec.ts › fails", message: "boom" },
        ],
      });
      const before = Option.getOrThrow(yield* Cards.get(nightly!.id));
      const seen = yield* mainRedFromCardsWrite(fromCards(projectId));
      const after = Option.getOrThrow(yield* Cards.get(nightly!.id));
      const lines = (yield* CardActivity.list(nightly!.id, 50)).map((a) => a.text);
      return { nightly, seen, before, after, lines, count: (yield* Cards.listByProject(projectId)).length };
    }),
  );
  expect(got.seen).toEqual({ id: got.nightly!.id, opened: false });
  expect(got.after.title).toBe(got.before.title);
  expect(got.after.title).toContain("b.spec.ts");
  expect(got.after.description).toBe(got.before.description);
  expect(got.lines.some((l) => l.startsWith("Also failing on main at bbbbbbbbbb"))).toBe(true);
  expect(got.count).toBe(1);
});

test("an owner's open card whose title names the failing spec is the one: no second card opened", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      yield* Cards.insert({
        id: "owner-red",
        projectId,
        column: "in_progress",
        rank: "a0",
        title: "Main is red: phase-10-audit ui-audit",
        description: "mine",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      const seen = yield* mainRedFromCardsWrite(fromCards(projectId, "e2e/phase-10-audit.spec.ts › ui-audit"));
      const lines = (yield* CardActivity.list("owner-red", 50)).map((a) => a.text);
      return { seen, lines, cards: yield* Cards.listByProject(projectId) };
    }),
  );
  expect(got.seen).toEqual({ id: "owner-red", opened: false });
  expect(got.cards).toHaveLength(1);
  expect(got.cards[0]).toMatchObject({ title: "Main is red: phase-10-audit ui-audit", description: "mine" });
  expect(got.lines.some((l) => l.startsWith("Also failing on main"))).toBe(true);
});

// Harness 2026-12-14: "main is red" cards were opened with the `tests-failed` attention, and the
// dispatcher never pulls a To do card with an attention, so each sat in To do (merges held for it)
// until the owner moved it by hand. Now it is opened with none and is the dispatcher's next pick,
// ahead of every other To do card, in this project or another.
const todoCard = (projectId: string, id: string, title: string) =>
  Cards.insert({ id, projectId, column: "todo", rank: "a0", title, description: "", agent: "claude", model: "m", permissionMode: "auto", accountId: "a", priority: "high" });

const pickOn = (rows: ReadonlyArray<Cards.CardRow>, otherProject: ReadonlyArray<string>, freeSlots: number) =>
  pickNext({
    freeSlots,
    nowMs: Date.parse("2026-12-14T08:00:00Z"),
    projects: [
      // Another project, dispatched longest ago (never), with its own ready Medium cards.
      { id: "other", autoPull: true, lastDispatchedAt: null, todo: otherProject.map((id) => ({ id, title: id, attention: null, accountId: "a", dependsOn: [], overDepth: false })) },
      {
        id: "p",
        autoPull: true,
        lastDispatchedAt: Date.parse("2026-12-14T07:59:00Z"),
        todo: [...rows]
          .filter((c) => c.column === "todo")
          .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
          .map((c) => ({ id: c.id, title: c.title, attention: c.attention, accountId: c.accountId, dependsOn: [], overDepth: false, priority: c.priority })),
      },
    ],
    satisfied: () => true,
    titleOf: (id) => id,
    isDone: () => false,
    accountBlock: () => null,
  });

test("a main is red card the harness opens is pulled by the dispatcher at once, ahead of other To do cards", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      yield* todoCard(projectId, "owner-1", "New chat screen");
      const nightly = yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts"));
      const nightlyRows = yield* Cards.listByProject(projectId);
      return { nightly, nightlyRows };
    }),
  );
  const row = got.nightlyRows.find((c) => c.id === got.nightly!.id)!;
  expect(row).toMatchObject({ column: "todo", attention: null, priority: "urgent" });
  // One free slot: it takes it, before this project's other card and the other project's.
  const one = pickOn(got.nightlyRows, ["x1", "x2"], 1);
  expect(one.start).toEqual([got.nightly!.id]);
  expect(one.waiting.has(got.nightly!.id)).toBe(false);
});

test("the board's main is red card (seen on cards) is pulled at once too", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      yield* todoCard(projectId, "owner-1", "Pull requests design sync");
      const made = yield* mainRedFromCardsWrite(fromCards(projectId));
      return { made, rows: yield* Cards.listByProject(projectId) };
    }),
  );
  expect(got.rows.find((c) => c.id === got.made!.id)).toMatchObject({ attention: null, priority: "urgent" });
  expect(pickOn(got.rows, ["x1"], 1).start).toEqual([got.made!.id]);
});

test("a red card still parked by the old rule (tests-failed) is released by the next red write; another attention stays", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const first = yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts"));
      yield* Cards.setAttention(first!.id, "tests-failed", "old note");
      yield* mainRedWrite(night(projectId, "run-2", "e2e/a.spec.ts"));
      const released = Option.getOrThrow(yield* Cards.get(first!.id));
      yield* Cards.setAttention(first!.id, "failed", "could not start");
      yield* mainRedWrite(night(projectId, "run-3", "e2e/a.spec.ts"));
      const kept = Option.getOrThrow(yield* Cards.get(first!.id));
      return { released, kept };
    }),
  );
  expect(got.released).toMatchObject({ attention: null, lastError: null });
  expect(got.kept.attention).toBe("failed");
});

// Review 2026-12-21: on a board with auto-pull off nothing starts the red card, so it waits in
// Needs you; with auto-pull on it keeps no attention, and an attention it already has is kept.
test("a red card waits in Needs you when the board's auto-pull is off, and only then", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const made = yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts"));
      const id = made!.id;
      yield* holdMainRedWhenAutoPullOff(id, true);
      const on = Option.getOrThrow(yield* Cards.get(id));
      yield* holdMainRedWhenAutoPullOff(id, false);
      const off = Option.getOrThrow(yield* Cards.get(id));
      yield* Cards.setAttention(id, "failed", "start failed");
      yield* holdMainRedWhenAutoPullOff(id, false);
      const kept = Option.getOrThrow(yield* Cards.get(id));
      return { on, off, kept };
    }),
  );
  expect(got.on.attention).toBeNull();
  expect(got.off).toMatchObject({ attention: "tests-failed", lastError: MAIN_RED_AUTO_PULL_OFF });
  expect(got.kept).toMatchObject({ attention: "failed", lastError: "start failed" });
});

// Review 2026-12-21: turning auto-pull back on releases that hold (and only that one).
test("turning auto-pull on releases the auto-pull-off hold, not other attentions", async () => {
  const got = await boot((projectId) =>
    Effect.gen(function* () {
      const held = (yield* mainRedWrite(night(projectId, "run-1", "e2e/a.spec.ts")))!.id;
      yield* holdMainRedWhenAutoPullOff(held, false);
      const released = yield* releaseMainRedAutoPullHold(projectId);
      const afterRelease = Option.getOrThrow(yield* Cards.get(held));
      yield* Cards.setAttention(held, "tests-failed", "real failure");
      const releasedAgain = yield* releaseMainRedAutoPullHold(projectId);
      return { released, afterRelease, releasedAgain, kept: Option.getOrThrow(yield* Cards.get(held)) };
    }),
  );
  expect(got.released).toBe(1);
  expect(got.afterRelease).toMatchObject({ attention: null, lastError: null });
  expect(got.releasedAgain).toBe(0);
  expect(got.kept).toMatchObject({ attention: "tests-failed", lastError: "real failure" });
});
