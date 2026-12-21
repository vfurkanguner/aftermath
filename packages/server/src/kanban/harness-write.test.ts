import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { mergeSendBackWrite } from "./engine.js";
import { clearHarnessStreak, type HarnessFailure, harnessFailureWrite, problemReportWrite } from "./harness-write.js";

/**
 * Harness-caused failures (`harnessFailureWrite`): no automatic round spent, `harness-error` with
 * the raw reason, and after 2 identical ones the card stops with one "Harness: …" Todo card.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "harness-write-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      projectId = project.id;
      for (const id of ["card-1", "card-2"]) {
        yield* Cards.insert({
          id,
          projectId: project.id,
          column: "done",
          rank: id === "card-1" ? "a0" : "a1",
          title: `Card ${id}`,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
      }
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const card = (id = "card-1") => Cards.get(id).pipe(Effect.map(Option.getOrThrow));
const harnessCards = () =>
  Cards.listByProject(projectId).pipe(Effect.map((rows) => rows.filter((r) => r.title.startsWith("Harness: "))));
const sandboxDenied: HarnessFailure = {
  origin: "harness",
  where: "npx vp test run",
  reason: "sandbox-denied",
  detail: "ps: Operation not permitted",
  retried: true,
};

test("a harness failure spends no round: harness-error with the raw reason, tried again", async () => {
  await boot(
    Effect.gen(function* () {
      const out = yield* harnessFailureWrite(yield* card(), sandboxDenied);
      expect(out.stopped).toBe(false);
      expect(out.harnessCardId).toBeNull();
      const after = yield* card();
      expect(after.autoRounds).toBe(0);
      expect(after.column).toBe("done");
      expect(after.attention).toBe("harness-error");
      expect(after.lastError).toContain("ps: Operation not permitted");
      expect(after.lastError).toContain("no automatic round spent");
      expect(after.harnessReason).toBe("npx vp test run: sandbox-denied");
      expect(after.harnessCount).toBe(1);
      expect(yield* harnessCards()).toEqual([]);
    }),
  );
});

test("harness failures never consume rounds, where a card failure does", async () => {
  await boot(
    Effect.gen(function* () {
      // A card with one round left: a harness failure leaves it (a card failure would spend it).
      yield* Cards.setAutoRounds("card-1", 2);
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      yield* harnessFailureWrite(yield* card(), { ...sandboxDenied, reason: "missing-tool", detail: "sh: vp: command not found" });
      expect((yield* card()).autoRounds).toBe(2);
      // The same card's real check failure spends its last round.
      yield* Cards.enqueueMerge("card-1", "pipeline");
      const fix = yield* mergeSendBackWrite(yield* card(), { kind: "check-failed", note: "AssertionError", check: "npx vp test run" }, {
        autoPipeline: true,
        autoRounds: 3,
      });
      expect(fix?.round).toBe(3);
    }),
  );
});

test("a failure nothing retries (a gate stop) says it waits for the owner, never 'tried once more'", async () => {
  await boot(
    Effect.gen(function* () {
      const gate: HarnessFailure = {
        origin: "harness",
        where: "secret gate",
        reason: "gate-on-generated-output",
        detail: "found in e2e/artifacts only",
        retried: false,
      };
      const out = yield* harnessFailureWrite(yield* card(), gate);
      expect(out.message).not.toContain("tried once more");
      expect(out.message).toContain("Nothing retries it by itself");
      const lines = (yield* CardActivity.list("card-1", 20)).map((r) => r.text);
      expect(lines.at(-1)).toContain("waiting for the owner");
    }),
  );
});

test("the streak is only 'in a row': a move to another column, or the step passing, clears it", async () => {
  await boot(
    Effect.gen(function* () {
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      // The card left Done (and came back): the next identical failure is a first one again.
      yield* Cards.move("card-1", "in_progress", "a0");
      expect((yield* card()).harnessCount).toBe(0);
      yield* Cards.move("card-1", "done", "a5");
      expect((yield* harnessFailureWrite(yield* card(), sandboxDenied)).stopped).toBe(false);
      // A re-rank in the same column keeps it.
      yield* Cards.move("card-1", "done", "a6");
      expect((yield* card()).harnessCount).toBe(1);
      // The secret gate passing clears only its own streak.
      yield* Cards.clearHarnessAt("card-1", "secret gate");
      expect((yield* card()).harnessCount).toBe(1);
      yield* Cards.clearHarnessAt("card-1", "npx vp test run");
      expect((yield* card()).harnessReason).toBeNull();
    }),
  );
});

test("2 identical harness failures stop the card and open one Todo card; another stuck card adds its evidence to the same one", async () => {
  await boot(
    Effect.gen(function* () {
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      const second = yield* harnessFailureWrite(yield* card(), sandboxDenied);
      expect(second.stopped).toBe(true);
      const opened = yield* harnessCards();
      expect(opened).toHaveLength(1);
      const harness = opened[0]!;
      expect(second.harnessCardId).toBe(harness.id);
      expect(harness.title).toBe("Harness: npx vp test run — the sandbox denied the check");
      expect(harness.column).toBe("todo");
      expect(harness.description).toContain("(card-1)");
      expect(harness.description).toContain("ps: Operation not permitted");
      const stuck = yield* card();
      expect(stuck.attention).toBe("harness-error");
      expect(stuck.lastError).toContain(`“${harness.title}”`);
      expect(stuck.autoRounds).toBe(0);
      const lines = (yield* CardActivity.list("card-1", 20)).map((r) => r.text);
      expect(lines.at(-1)).toContain("stopped, harness card opened");

      // A third identical failure of the same card: still one card, its evidence not repeated.
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      expect(yield* harnessCards()).toHaveLength(1);
      expect((yield* harnessCards())[0]!.description.split("(card-1)")).toHaveLength(2);

      // Another card stuck on the same reason: the same harness card, with its evidence added.
      yield* harnessFailureWrite(yield* card("card-2"), sandboxDenied);
      const other = yield* harnessFailureWrite(yield* card("card-2"), sandboxDenied);
      expect(other.harnessCardId).toBe(harness.id);
      const after = yield* harnessCards();
      expect(after).toHaveLength(1);
      expect(after[0]!.description).toContain("(card-2)");
    }),
  );
});

test("a different reason starts the streak over; a pass clears it", async () => {
  await boot(
    Effect.gen(function* () {
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      const other = yield* harnessFailureWrite(yield* card(), { ...sandboxDenied, reason: "check-timeout", detail: "timed out" });
      expect(other.stopped).toBe(false);
      expect((yield* card()).harnessCount).toBe(1);
      yield* clearHarnessStreak(yield* card());
      const cleared = yield* card();
      expect(cleared.harnessReason).toBeNull();
      expect(cleared.harnessCount).toBe(0);
      expect(yield* harnessCards()).toEqual([]);
    }),
  );
});

test("sandbox skips are stored and read back; none clears them", async () => {
  await boot(
    Effect.gen(function* () {
      const skips = { count: 3, tests: [{ name: "needs ps", reason: "setuid ps is refused" }] };
      yield* Cards.setSandboxSkips("card-1", skips);
      expect(yield* Cards.sandboxSkips("card-1")).toEqual(skips);
      // The board reads the count straight off the card's row (the "N tests skipped" chip).
      expect((yield* card()).sandboxSkipCount).toBe(3);
      yield* Cards.setSandboxSkips("card-1", null);
      expect(yield* Cards.sandboxSkips("card-1")).toBeNull();
      expect((yield* card()).sandboxSkipCount).toBe(0);
      // A row that does not decode never breaks the board: it counts none.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE cards SET sandbox_skips = ${"{not json"} WHERE id = ${"card-1"}`;
      expect((yield* card()).sandboxSkipCount).toBe(0);
      expect(yield* Cards.sandboxSkips("card-1")).toBeNull();
    }),
  );
});

/** AFT-606: an open card on the same subject (the owner's own) tracks it; no duplicate opens. */
let ownerRank = 0;
const ownerCard = (id: string, title: string, column: "todo" | "backlog" | "done" | "in_progress" = "todo") =>
  Cards.insert({
    id,
    projectId,
    column,
    rank: `b${ownerRank++}`,
    title,
    description: "The owner's own card.",
    agent: "claude",
    model: "m",
    permissionMode: "auto",
    accountId: "claude-default",
  });
const activity = (id: string) => CardActivity.list(id, 100).pipe(Effect.map((rows) => rows.map((r) => r.text)));

test("AFT-606: a repeated harness failure on a subject a waiting owner card tracks goes to that card's activity (its brief untouched), opening no duplicate", async () => {
  await boot(
    Effect.gen(function* () {
      yield* ownerCard("owner-1", "Sandbox denied the check in npx vp test run");
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      const out = yield* harnessFailureWrite(yield* card(), sandboxDenied);
      expect(out.stopped).toBe(true);
      expect(out.harnessCardId).toBe("owner-1");
      // The stuck card names the card that tracks it, not a harness title no card has.
      expect(out.message).toContain("“Sandbox denied the check in npx vp test run”");
      expect(yield* harnessCards()).toEqual([]);
      expect((yield* card("owner-1")).description).toBe("The owner's own card.");
      const lines = yield* activity("owner-1");
      expect(lines.filter((l) => l.startsWith("Harness evidence (card-1)"))).toHaveLength(1);
      expect(lines.some((l) => l.startsWith("Tracks the harness's"))).toBe(true);
    }),
  );
});

test("AFT-606: a card being worked on, or the failing card itself, never absorbs the harness card", async () => {
  await boot(
    Effect.gen(function* () {
      // A product card in progress whose title happens to hold the subject's words.
      yield* ownerCard("busy-1", "Show the check a sandbox denied in npx vp test run", "in_progress");
      // The failing card's own title holds them too.
      yield* Cards.update("card-1", { title: "Fix the sandbox denied check in npx vp test run" });
      yield* harnessFailureWrite(yield* card(), sandboxDenied);
      const out = yield* harnessFailureWrite(yield* card(), sandboxDenied);
      const opened = yield* harnessCards();
      expect(opened).toHaveLength(1);
      expect(out.harnessCardId).toBe(opened[0]!.id);
      expect((yield* card("busy-1")).description).toBe("The owner's own card.");
      expect((yield* activity("busy-1")).some((l) => l.startsWith("Harness evidence"))).toBe(false);
    }),
  );
});

test("AFT-614: a product card whose title only shares the kind's words never tracks the harness problem", async () => {
  await boot(
    Effect.gen(function* () {
      // In Backlog: the harness card it must not stand in for opens in To do.
      yield* ownerCard("product-1", "Show an offline banner when the network failed", "backlog");
      const report = (cardId: string, id: string) =>
        Effect.gen(function* () {
          return yield* problemReportWrite(yield* card(cardId), { id, kind: "network", message: "ENOTFOUND registry", nowMs: Date.now() });
        });
      yield* report("card-1", "r1");
      yield* report("card-2", "r2");
      expect(yield* harnessCards()).toHaveLength(1);
      expect((yield* activity("product-1")).some((l) => l.startsWith("Harness evidence") || l.startsWith("Tracks the harness"))).toBe(false);
    }),
  );
});

test("AFT-606: repeated agent reports on a subject a waiting owner card tracks add to it; Done, busy or unrelated cards do not count", async () => {
  await boot(
    Effect.gen(function* () {
      yield* ownerCard("done-1", "The network failed during installs", "done");
      yield* ownerCard("other-1", "Make the network page faster");
      yield* ownerCard("owner-1", "Network failed inside card sandboxes");
      const report = (cardId: string, id: string, builtAt?: string) =>
        Effect.gen(function* () {
          return yield* problemReportWrite(yield* card(cardId), {
            id,
            kind: "network",
            message: "ENOTFOUND registry",
            nowMs: Date.now(),
            ...(builtAt === undefined ? {} : { builtAt }),
          });
        });
      yield* report("card-1", "r1");
      const title = yield* report("card-2", "r2");
      // The agent is told the card that really tracks it.
      expect(title).toBe("Network failed inside card sandboxes");
      expect(yield* harnessCards()).toEqual([]);
      expect((yield* card("owner-1")).description).toBe("The owner's own card.");
      const lines = yield* activity("owner-1");
      expect(lines.some((l) => l.startsWith("Harness evidence (card-1)"))).toBe(true);
      expect(lines.some((l) => l.startsWith("Harness evidence (card-2)"))).toBe(true);
      expect(yield* activity("other-1")).not.toContainEqual(expect.stringContaining("Harness evidence"));

      // The owner card reaches Done: an app built before that is known to lack the fix, so its
      // reports open nothing (the fix is found through the tracking card, not the harness title).
      yield* Cards.move("owner-1", "done", "z9");
      expect(yield* report("card-1", "r3", "2000-01-01T00:00:00.000Z")).toBeNull();
      expect(yield* report("card-2", "r4", "2000-01-01T00:00:00.000Z")).toBeNull();
      expect(yield* harnessCards()).toEqual([]);
    }),
  );
});
