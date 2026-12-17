import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumn, type CardKind, FOLLOW_UPS_TASK_TITLE, isFollowUpInBacklog, type ReviewFinding } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as ScheduledStore from "../scheduled/store.js";
import { autoPullable, todoWaitingFor } from "./dispatcher.js";
import {
  followUpKey,
  followUpsBatchWrite,
  followUpsWrite,
  GOAL_FOLLOW_UPS_OPENED_LINE,
  goalFollowUpDependsOn,
  isFollowUpCard,
  migrateGoalFollowUps,
  migrateGoalFollowUpsAtBoot,
  movedToGoalLine,
  syncGoalFollowUp,
} from "./follow-ups.js";
import { childrenOf, goalStatusOf } from "./goals.js";
import { followUpsLine } from "./pipeline.js";
import { rankAt } from "./ranks.js";

/*
 * Goals 4 (owner decision 2026-12-11): the minor and nit findings of a goal's card go to the
 * goal's one follow-up child, which runs last and holds the goal open; cards with no goal keep the
 * weekly batch. Each test names the failure it guards against.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "goal-follow-ups-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

let seq = 0;
const makeCard = (p: { title: string; column?: BoardColumn; kind?: CardKind; parentId?: string; dependsOn?: string[] }) =>
  Effect.gen(function* () {
    const column = p.column ?? "review";
    const ranks = yield* Cards.neighbours(projectId, column);
    const id = `card-${++seq}`;
    yield* Cards.insert({
      id,
      projectId,
      column,
      rank: rankAt(ranks, ranks.length),
      title: p.title,
      description: `About ${p.title}.`,
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
      ...(p.kind === undefined ? {} : { kind: p.kind }),
      ...(p.parentId === undefined ? {} : { parentId: p.parentId }),
    });
    if (p.dependsOn !== undefined) yield* Cards.setDependsOn(id, p.dependsOn);
    return Option.getOrThrow(yield* Cards.get(id));
  });
const get = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));
const lines = (id: string) => CardActivity.list(id, 50).pipe(Effect.map((rows) => rows.map((r) => r.text)));
const all = () => Cards.listByProject(projectId);
const moveTo = (id: string, column: BoardColumn) =>
  Effect.gen(function* () {
    const ranks = yield* Cards.neighbours(projectId, column);
    yield* Cards.move(id, column, rankAt(ranks, ranks.length)).pipe(Effect.orDie);
  });
const goalFollowUps = (goalId: string) =>
  all().pipe(Effect.map((cards) => cards.filter((c) => c.parentId === goalId && c.kind === "follow-up")));

const MINOR: ReviewFinding = { file: "src/a.ts", line: 3, severity: "minor", text: "MINOR: the label is cut" };
const NIT: ReviewFinding = { file: "src/b.ts", line: 7, severity: "nit", text: "NIT: a typo" };

/** A goal with three cards: one in Review (its findings come now), one in To do, one Done. */
const goalWithCards = () =>
  Effect.gen(function* () {
    const goal = yield* makeCard({ title: "Ship search", column: "backlog", kind: "goal" });
    const reviewed = yield* makeCard({ title: "Index", parentId: goal.id });
    const waiting = yield* makeCard({ title: "Query UI", column: "todo", parentId: goal.id });
    const done = yield* makeCard({ title: "Schema", column: "done", parentId: goal.id });
    return { goal, reviewed, waiting, done };
  });

// Failure: a goal's findings became loose Backlog cards, collected weekly, apart from their goal.
test("findings of a goal's card land in the goal's one follow-up child: made once, deduped", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed, waiting } = yield* goalWithCards();
      const id = yield* followUpsWrite(reviewed, [MINOR]);
      expect(id).not.toBeNull();
      const child = yield* get(id ?? "");
      expect(child).toMatchObject({ title: "Follow-ups: Ship search", kind: "follow-up", parentId: goal.id, column: "todo" });
      expect(child.followUpKeys).toEqual([followUpKey(MINOR)]);
      expect(child.description).toContain("MINOR: the label is cut");
      expect(yield* lines(child.id)).toContain(GOAL_FOLLOW_UPS_OPENED_LINE);
      expect(yield* lines(reviewed.id)).toContain(followUpsLine(1));
      // Its own review still opens no follow-up.
      expect(isFollowUpCard(child)).toBe(true);

      // Another card of the goal: the same child, a new section; the finding seen before is deduped.
      const second = yield* get(waiting.id);
      expect(yield* followUpsWrite(second, [MINOR, NIT])).toBe(child.id);
      const after = yield* get(child.id);
      expect(after.followUpKeys).toEqual([followUpKey(MINOR), followUpKey(NIT)]);
      expect(after.description).toContain("NIT: a typo");
      expect(after.description.split("NIT: a typo").length).toBe(2);
      // Only the already-open finding again: nothing new is opened.
      expect(yield* followUpsWrite(second, [NIT])).toBeNull();
      expect(yield* goalFollowUps(goal.id)).toHaveLength(1);

      // No loose card in Backlog, and no weekly task for a goal's findings.
      const cards = yield* all();
      expect(cards.filter((c) => c.kind === "follow-up" && c.parentId === null)).toEqual([]);
      expect((yield* ScheduledStore.listTasks(projectId)).some((t) => t.title === FOLLOW_UPS_TASK_TITLE)).toBe(false);
    }),
  );
});

// Failure: the follow-up child ran before the goal's other cards were done.
test("the follow-up child waits for the goal's other open cards and is pulled like any child", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed, waiting, done } = yield* goalWithCards();
      const archived = yield* makeCard({ title: "Dropped", column: "backlog", parentId: goal.id });
      yield* Cards.setAttention(archived.id, "cancelled", "archived");
      const loose = yield* makeCard({ title: "No goal", column: "todo" });
      const id = (yield* followUpsWrite(reviewed, [MINOR])) ?? "";
      // Open siblings only: not the Done one, not the archived one, not itself.
      expect([...(yield* get(id)).dependsOn].sort()).toEqual([reviewed.id, waiting.id].sort());

      // A card added to the goal later is waited on too.
      const later = yield* makeCard({ title: "Ranking", column: "todo", parentId: goal.id });
      expect(yield* syncGoalFollowUp(projectId, goal.id)).toBe(true);
      expect((yield* get(id)).dependsOn).toContain(later.id);
      // Archived later: no longer waited on.
      yield* Cards.setAttention(later.id, "cancelled", "archived");
      yield* moveTo(later.id, "backlog");
      expect(yield* syncGoalFollowUp(projectId, goal.id)).toBe(true);
      expect((yield* get(id)).dependsOn).not.toContain(later.id);
      // A sibling that waits on the follow-up child is left out (no loop).
      const after = yield* makeCard({ title: "After it", column: "todo", parentId: goal.id, dependsOn: [id] });
      expect(goalFollowUpDependsOn(yield* get(id), yield* all())).not.toContain(after.id);
      expect(done.column).toBe("done");

      // Pulled like any child (the dispatcher's own dependency check holds it); a loose follow-up never is.
      const child = yield* get(id);
      expect(autoPullable(child)).toBe(true);
      expect(todoWaitingFor(child, true, () => null)).toBeNull();
      expect(autoPullable({ column: "todo", kind: "follow-up", parentId: null })).toBe(false);
      expect(isFollowUpInBacklog({ column: "backlog", badge: null, kind: "follow-up", parentId: goal.id })).toBe(false);
      // The weekly batch never collects it.
      const batch = yield* followUpsBatchWrite({
        projectId,
        date: "2026-12-14",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
        createdByTask: { label: "Collect follow-ups", runId: "r" },
      });
      expect(batch).toBeNull();
      expect((yield* get(id)).attention).toBeNull();
      expect(loose.parentId).toBeNull();
    }),
  );
});

// Failure: the goal showed Done while its follow-ups were still open.
test("the goal is Done only once its follow-up child is Done or archived", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed, waiting } = yield* goalWithCards();
      const id = (yield* followUpsWrite(reviewed, [MINOR])) ?? "";
      yield* moveTo(reviewed.id, "done");
      yield* moveTo(waiting.id, "done");
      const status = () => all().pipe(Effect.map((cards) => goalStatusOf(childrenOf(cards, goal.id))));
      expect((yield* status()).column).toBe("in_progress");
      expect((yield* status()).progress).toMatchObject({ done: 3, total: 4 });
      yield* moveTo(id, "done");
      expect((yield* status()).column).toBe("done");
      yield* moveTo(id, "backlog");
      yield* Cards.setAttention(id, "cancelled", "archived");
      expect((yield* status()).column).toBe("done");
    }),
  );
});

// Failure: a card with no goal (or an archived goal) lost the weekly batch.
test("a card with no goal keeps its loose Backlog follow-up card and the weekly task", async () => {
  await boot(
    Effect.gen(function* () {
      const card = yield* makeCard({ title: "Agent import" });
      const id = (yield* followUpsWrite(card, [MINOR])) ?? "";
      expect(yield* get(id)).toMatchObject({ title: "Follow-ups: Agent import", kind: "follow-up", parentId: null, column: "backlog" });
      expect((yield* get(id)).dependsOn).toEqual([card.id]);
      expect(autoPullable({ ...(yield* get(id)), column: "todo" })).toBe(false);
      expect((yield* ScheduledStore.listTasks(projectId)).some((t) => t.title === FOLLOW_UPS_TASK_TITLE)).toBe(true);

      // A card whose goal is archived: the usual loose card.
      const goal = yield* makeCard({ title: "Old goal", column: "backlog", kind: "goal" });
      yield* Cards.setAttention(goal.id, "cancelled", "archived");
      const orphan = yield* makeCard({ title: "Leftover", parentId: goal.id });
      const looseId = (yield* followUpsWrite(orphan, [NIT])) ?? "";
      expect(yield* get(looseId)).toMatchObject({ title: "Follow-ups: Leftover", parentId: null, column: "backlog" });
    }),
  );
});

// Failure: follow-up cards opened before Goals 4 stayed loose, apart from their goal.
test("migration: open loose follow-ups of a goal's cards move into the goal's follow-up child", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed, waiting } = yield* goalWithCards();
      const plain = yield* makeCard({ title: "Plain", column: "done" });
      const mk = (source: { id: string; title: string }, f: ReviewFinding, column: BoardColumn = "backlog") =>
        Effect.gen(function* () {
          const c = yield* makeCard({ title: `Follow-ups: ${source.title}`, column, kind: "follow-up", dependsOn: [source.id] });
          yield* Cards.setFollowUpKeys(c.id, [followUpKey(f)]);
          return c;
        });
      const a = yield* mk(reviewed, MINOR);
      const b = yield* mk(waiting, NIT, "todo");
      const other = yield* mk(plain, NIT);

      expect(yield* migrateGoalFollowUps(projectId)).toBe(2);
      const [child] = yield* goalFollowUps(goal.id);
      if (child === undefined) throw new Error("goal follow-up child expected");
      expect(child).toMatchObject({ title: "Follow-ups: Ship search", column: "todo" });
      expect([...child.followUpKeys].sort()).toEqual([followUpKey(MINOR), followUpKey(NIT)].sort());
      expect(child.description).toContain(`## Follow-ups: Index`);
      expect(child.description).toContain(`## Follow-ups: Query UI`);
      expect([...child.dependsOn].sort()).toEqual([reviewed.id, waiting.id].sort());
      for (const moved of [a, b]) {
        const now = yield* get(moved.id);
        expect(now).toMatchObject({ column: "backlog", attention: "cancelled", followUpOf: child.id });
        expect(yield* lines(moved.id)).toContain(movedToGoalLine("Follow-ups: Ship search"));
      }
      // A card with no goal keeps its loose follow-up card.
      expect(yield* get(other.id)).toMatchObject({ column: "backlog", attention: null });

      // Idempotent: run again (as at every boot), nothing moves.
      expect(yield* migrateGoalFollowUpsAtBoot()).toEqual([]);
      expect(yield* goalFollowUps(goal.id)).toHaveLength(1);
    }),
  );
});

// Follow-ups 5.3: a finding that comes while the follow-up child runs is not lost in it (the run
// would never read it): a new follow-up child takes it. Kept on purpose, so tested.
test("findings while the goal's follow-up child is running go to a new follow-up child in To do", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed, waiting } = yield* goalWithCards();
      const first = (yield* followUpsWrite(reviewed, [MINOR])) ?? "";
      yield* moveTo(first, "in_progress");
      const second = (yield* followUpsWrite(yield* get(waiting.id), [NIT])) ?? "";
      expect(second).not.toBe(first);
      expect(yield* get(second)).toMatchObject({ kind: "follow-up", parentId: goal.id, column: "todo" });
      expect((yield* get(second)).description).toContain("NIT: a typo");
      expect((yield* get(first)).description).not.toContain("NIT: a typo");
      expect(yield* goalFollowUps(goal.id)).toHaveLength(2);
    }),
  );
});

// Follow-ups 5.3: a loose card whose findings the goal's child already holds is not written twice.
test("migration: findings the goal's follow-up child already holds are not added again", async () => {
  await boot(
    Effect.gen(function* () {
      const { goal, reviewed } = yield* goalWithCards();
      const child = (yield* followUpsWrite(reviewed, [MINOR])) ?? "";
      const before = (yield* get(child)).description;
      const loose = yield* makeCard({ title: "Follow-ups: Index", column: "backlog", kind: "follow-up", dependsOn: [reviewed.id] });
      yield* Cards.setFollowUpKeys(loose.id, [followUpKey(MINOR)]);
      expect(yield* migrateGoalFollowUps(projectId)).toBe(1);
      expect((yield* get(child)).description).toBe(before);
      expect(yield* get(loose.id)).toMatchObject({ attention: "cancelled", followUpOf: child });
      expect(yield* goalFollowUps(goal.id)).toHaveLength(1);
    }),
  );
});
