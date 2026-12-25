import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_DESCRIPTION_MAX_BYTES, FLAKY_THRESHOLD, type TestReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as TestFlakes from "../db/test-flakes.js";
import {
  FLAKY_CARD_OPENED_LINE,
  flakyBadgeExpiresInMs,
  flakyCardDescription,
  flakyCardListed,
  flakyTextKey,
  flakyCardNames,
  flakyCardTitle,
  flakyCount,
  flakyLedgerWrite,
  flakyRunLine,
} from "./flaky-tests.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { testFailurePrompt } from "./prompt.js";
import { runSuite, type SuiteOutcome } from "./test-run.js";

/*
 * Flaky-test policy (owner 2026-12-09): a test that failed, then passed on its retry on the same
 * branch is flaky. It never fails the run (no round), the report lists it apart, the flaky ledger
 * records it, and 3 flakes in 7 days open the project's one "Flaky tests: …" Todo card.
 */

const dirs: string[] = [];
const runs = new SuiteRuns();
// Passed, failed or timed out: no fake suite outlives its test (hotfix 2026-12-09).
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const SHA = "0123456789abcdef0123456789abcdef01234567";
const WOBBLY = "phase-5-review.spec.ts › drag › drops the card";
const OTHER = "phase-6.spec.ts › scroll keeps its place";

// ---------------------------------------------------------------- the report

/** Runs a fake suite that writes `doc` as its report and exits `code`. */
const suiteWith = (doc: unknown, code: number): Promise<SuiteOutcome> => {
  const root = runs.root("flaky-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(doc))});
process.exit(${code});`,
  );
  return runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: ".aftermath/e2e/run",
      reportDir: join(root, "kept"),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
    }),
  );
};

const flakyResult = {
  titlePath: ["drag", "drops the card"],
  file: "phase-5-review.spec.ts",
  status: "flaky",
  flakyOnRetry: true,
  attempts: [{ error: { message: "rpc GetCard: no Exit within 5000 ms" } }, {}],
};

describe("the kept report", () => {
  test("failed, then passed on retry: the run passes, the flaky test is listed apart with its first message", async () => {
    const outcome = await suiteWith(
      {
        schemaVersion: "report-1",
        commit: SHA,
        run: {
          results: [{ titlePath: ["ok"], file: "phase-1.spec.ts", status: "passed", attempts: [{}] }, flakyResult],
          summary: { selected: 2, passed: 1, failed: 0, flaky: 1 },
        },
      },
      0,
    );
    expect(outcome.kind).toBe("passed");
    if (outcome.kind === "error") return;
    expect(outcome.report.failed).toBe(0);
    expect(outcome.report.failures).toEqual([]);
    expect(outcome.report.flaky).toEqual([{ name: WOBBLY, message: "rpc GetCard: no Exit within 5000 ms" }]);
    expect(outcome.report.commit).toBe(SHA);
    // The ledger's input: every flaky test, uncapped.
    expect(outcome.flakyAll).toEqual([{ name: WOBBLY, message: "rpc GetCard: no Exit within 5000 ms" }]);
  });

  test("a real failure beside a flaky one: the run fails, and the report still lists the flaky one", async () => {
    const outcome = await suiteWith(
      {
        schemaVersion: "report-1",
        commit: "not a sha; dropped",
        run: {
          results: [
            flakyResult,
            {
              titlePath: ["broken"],
              file: "phase-6.spec.ts",
              status: "failed",
              attempts: [{ error: { message: "boom\n\n[failed again when re-run on this branch]" } }],
            },
          ],
          summary: { selected: 2, passed: 0, failed: 1, flaky: 1 },
        },
      },
      1,
    );
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "error") return;
    expect(outcome.report.failures.map((f) => f.name)).toEqual(["phase-6.spec.ts › broken"]);
    expect(outcome.report.flaky?.map((f) => f.name)).toEqual([WOBBLY]);
    expect(outcome.report.commit).toBeUndefined();
    // The fix turn is told which ones are flaky (not its failures).
    expect(testFailurePrompt(outcome.report)).toContain("Flaky (failed, then passed on retry on this branch");
    expect(testFailurePrompt(outcome.report)).toContain(WOBBLY);
  });
});

// ---------------------------------------------------------------- the ledger

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "flaky-ledger-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      projectId = project.id;
      for (const [i, id] of ["card-1", "card-2"].entries()) {
        yield* Cards.insert({
          id,
          projectId: project.id,
          column: "test",
          rank: `a${i}`,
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
const flakyCards = () =>
  Cards.listByProject(projectId).pipe(Effect.map((rows) => rows.filter((r) => r.title.startsWith("Flaky tests: "))));
const report = (...names: string[]): TestReport => ({
  passed: names.length,
  failed: 0,
  durationMs: 1,
  failures: [],
  flaky: names.map((name) => ({ name, message: `${name}: Test timeout of 30000ms exceeded.` })),
  commit: SHA,
});
const day = (n: number) => new Date(Date.UTC(2026, 11, n, 9, 0, 0));

describe("the flaky ledger", () => {
  test("each flaky test is recorded (spec › title, message, sha, date); the card says how many; no round spent", async () => {
    await boot(
      Effect.gen(function* () {
        const opened = yield* flakyLedgerWrite(yield* card(), "run-1", report(WOBBLY), day(9));
        expect(opened).toBeNull();
        const rows = yield* TestFlakes.since(projectId, day(1).toISOString(), [WOBBLY]);
        expect(rows).toEqual([
          {
            projectId,
            cardId: "card-1",
            cardTitle: "Card card-1",
            runId: "run-1",
            name: WOBBLY,
            message: `${WOBBLY}: Test timeout of 30000ms exceeded.`,
            sha: SHA,
            at: day(9).toISOString(),
          },
        ]);
        const after = yield* card();
        expect(after.autoRounds).toBe(0);
        expect(after.attention).toBeNull();
        expect((yield* CardActivity.list("card-1", 10)).map((a) => a.text)).toContain(flakyRunLine(1));
        expect(yield* flakyCount(projectId, day(9))).toBe(1);
      }),
    );
  });

  test("a flaky card is as confined as the cards whose runs showed the flakes", async () => {
    for (const confined of [false, true]) {
      await boot(
        Effect.gen(function* () {
          if (confined) yield* Cards.keepSandboxed("card-2");
          yield* flakyLedgerWrite(yield* card(), "r1", report(WOBBLY), day(3));
          yield* flakyLedgerWrite(yield* card("card-2"), "r2", report(WOBBLY), day(5));
          const id = (yield* flakyLedgerWrite(yield* card(), "r3", report(WOBBLY), day(8)))!;
          expect(yield* Cards.mustSandbox(id)).toBe(confined);
        }),
      );
    }
  });

  test(`flaky ${FLAKY_THRESHOLD} times in 7 days: one Todo card with the evidence; more flakes join it, never a second card`, async () => {
    await boot(
      Effect.gen(function* () {
        expect(yield* flakyLedgerWrite(yield* card(), "r1", report(WOBBLY, OTHER), day(3))).toBeNull();
        expect(yield* flakyLedgerWrite(yield* card("card-2"), "r2", report(WOBBLY), day(5))).toBeNull();
        expect(yield* flakyCards()).toEqual([]);
        const id = yield* flakyLedgerWrite(yield* card(), "r3", report(WOBBLY), day(8));
        expect(id).not.toBeNull();
        let cards = yield* flakyCards();
        expect(cards).toHaveLength(1);
        expect(cards[0]?.id).toBe(id);
        expect(cards[0]?.column).toBe("todo");
        expect(cards[0]?.title).toBe("Flaky tests: drops the card");
        expect(flakyCardNames(cards[0]?.description ?? "")).toEqual([WOBBLY]);
        expect(cards[0]?.description).toContain("Flaky 3 times in the last 7 days:");
        expect(cards[0]?.description).toContain("2026-12-05 09:00 · 0123456789 · “Card card-2” · phase-5-review.spec.ts");
        expect((yield* CardActivity.list(id ?? "", 5)).map((a) => a.text)).toContain(FLAKY_CARD_OPENED_LINE);

        // Another test reaches the threshold: it joins the same card (title and evidence).
        yield* flakyLedgerWrite(yield* card(), "r4", report(OTHER), day(8));
        expect(yield* flakyLedgerWrite(yield* card(), "r5", report(OTHER), day(9))).toBe(id);
        cards = yield* flakyCards();
        expect(cards).toHaveLength(1);
        expect(cards[0]?.title).toBe("Flaky tests: drops the card, scroll keeps its place");
        expect(flakyCardNames(cards[0]?.description ?? "")).toEqual([WOBBLY, OTHER]);

        // A test already on the card flaking again refreshes its evidence (no second card, no
        // "added" line).
        const linesBefore = (yield* CardActivity.list(id ?? "", 20)).length;
        expect(yield* flakyLedgerWrite(yield* card(), "r6", report(WOBBLY), day(9))).toBe(id);
        cards = yield* flakyCards();
        expect(cards).toHaveLength(1);
        expect(cards[0]?.description).toContain("Flaky 4 times in the last 7 days:");
        expect((yield* CardActivity.list(id ?? "", 20)).length).toBe(linesBefore);
        expect(yield* flakyCount(projectId, day(9))).toBe(2);
      }),
    );
  });

  test("the card's tests are its keys: an edited heading or a hand-made 'Flaky tests: …' card changes nothing", async () => {
    await boot(
      Effect.gen(function* () {
        // The owner's own card, titled like the policy's: never taken over.
        yield* Cards.insert({
          id: "mine",
          projectId,
          column: "todo",
          rank: "a0",
          title: "Flaky tests: investigate the drag",
          description: "My notes.",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
        for (const [i, d] of [3, 4, 5].entries()) yield* flakyLedgerWrite(yield* card(), `a${i}`, report(WOBBLY), day(d));
        const mine = Option.getOrThrow(yield* Cards.get("mine"));
        expect(mine.description).toBe("My notes.");
        const policy = (yield* flakyCards()).find((c) => c.id !== "mine");
        expect(flakyCardListed(policy!)).toEqual([WOBBLY]);
        expect(policy?.followUpKeys).toEqual([`flaky:${WOBBLY}`, flakyTextKey(policy?.description ?? "")]);
        // Someone edits the description while it waits: the next flake neither appends the test
        // again nor overwrites their text.
        yield* Cards.update(policy!.id, { description: "Rewritten by hand." });
        expect(yield* flakyLedgerWrite(yield* card(), "a4", report(WOBBLY), day(6))).toBeNull();
        let after = Option.getOrThrow(yield* Cards.get(policy!.id));
        expect(after.description).toBe("Rewritten by hand.");
        expect(flakyCardListed(after)).toEqual([WOBBLY]);
        expect((yield* CardActivity.list(policy!.id, 20)).map((a) => a.text).filter((t) => t.startsWith("Flaky tests added"))).toEqual([]);
        expect(yield* flakyCards()).toHaveLength(2);
        // A new test over the threshold joins it: its section is appended under the owner's text.
        for (const [i, d] of [4, 5, 6].entries()) yield* flakyLedgerWrite(yield* card(), `o${i}`, report(OTHER), day(d));
        after = Option.getOrThrow(yield* Cards.get(policy!.id));
        expect(after.description.startsWith("Rewritten by hand.\n")).toBe(true);
        expect(flakyCardNames(after.description)).toEqual([OTHER]);
        expect(flakyCardListed(after)).toEqual([WOBBLY, OTHER]);
        expect(after.title).toBe("Flaky tests: drops the card, scroll keeps its place");
      }),
    );
  });

  test("an unedited card stays the ledger's when an old flake leaves the window: its evidence keeps refreshing", async () => {
    await boot(
      Effect.gen(function* () {
        for (const [i, d] of [1, 2, 3].entries()) yield* flakyLedgerWrite(yield* card(), `a${i}`, report(WOBBLY), day(d));
        const id = (yield* flakyCards())[0]?.id ?? "";
        // Day 9: the day-1 flake is out of the window, so the old text can no longer be rebuilt.
        expect(yield* flakyLedgerWrite(yield* card(), "b0", report(WOBBLY), day(9))).toBe(id);
        let after = Option.getOrThrow(yield* Cards.get(id));
        expect(after.description).toContain("2026-12-09 09:00");
        expect(after.description).not.toContain("2026-12-01");
        expect(after.followUpKeys).toContain(flakyTextKey(after.description));
        // And the next flake still refreshes it.
        yield* flakyLedgerWrite(yield* card(), "b1", report(WOBBLY), day(10));
        after = Option.getOrThrow(yield* Cards.get(id));
        expect(after.description).toContain("2026-12-10 09:00");
      }),
    );
  });

  test("after its flaky card is Done, only flakes since then count for a test", async () => {
    await boot(
      Effect.gen(function* () {
        for (const [i, d] of [1, 2, 3].entries()) yield* flakyLedgerWrite(yield* card(), `a${i}`, report(WOBBLY), day(d));
        const first = (yield* flakyCards())[0];
        yield* Cards.move(first?.id ?? "", "done", "a9");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE cards SET updated_at = ${day(4).toISOString()} WHERE id = ${first?.id ?? ""}`;
        // One flake after the fix: no new card, though 4 are in the window.
        expect(yield* flakyLedgerWrite(yield* card(), "b0", report(WOBBLY), day(5))).toBeNull();
        expect(yield* flakyCards()).toHaveLength(1);
        // Three since the fix: a new card, with only those as evidence.
        yield* flakyLedgerWrite(yield* card(), "b1", report(WOBBLY), day(6));
        const id = yield* flakyLedgerWrite(yield* card(), "b2", report(WOBBLY), day(7));
        expect(id).not.toBeNull();
        const fresh = Option.getOrThrow(yield* Cards.get(id ?? ""));
        expect(fresh.description).toContain("Flaky 3 times in the last 7 days:");
        expect(fresh.description).not.toContain("2026-12-02");
      }),
    );
  });

  test("every flaky test of the run is recorded, past the report's cap", async () => {
    await boot(
      Effect.gen(function* () {
        const names = Array.from({ length: 55 }, (_, i) => `phase-${i}.spec.ts › t${i}`);
        const all = names.map((name) => ({ name, message: "boom" }));
        const capped: TestReport = { ...report(...names.slice(0, 50)), flakyOmitted: 5 };
        yield* flakyLedgerWrite(yield* card(), "r", capped, day(9), all);
        expect(yield* flakyCount(projectId, day(9))).toBe(55);
        expect((yield* CardActivity.list("card-1", 10)).map((a) => a.text)).toContain(flakyRunLine(55));
      }),
    );
  });

  test("the badge's next change: when the oldest flake in the window leaves it", async () => {
    await boot(
      Effect.gen(function* () {
        expect(yield* flakyBadgeExpiresInMs(projectId, day(9))).toBeNull();
        yield* flakyLedgerWrite(yield* card(), "r1", report(WOBBLY), day(3));
        yield* flakyLedgerWrite(yield* card(), "r2", report(OTHER), day(5));
        // Day 3's flake leaves the 7-day window on day 10.
        expect(yield* flakyBadgeExpiresInMs(projectId, day(9))).toBe(24 * 60 * 60_000);
      }),
    );
  });

  test("flakes older than 7 days do not count", async () => {
    await boot(
      Effect.gen(function* () {
        yield* flakyLedgerWrite(yield* card(), "r1", report(WOBBLY), day(1));
        yield* flakyLedgerWrite(yield* card(), "r2", report(WOBBLY), day(2));
        expect(yield* flakyLedgerWrite(yield* card(), "r3", report(WOBBLY), day(10))).toBeNull();
        expect(yield* flakyCards()).toEqual([]);
        expect(yield* flakyCount(projectId, day(20))).toBe(0);
      }),
    );
  });

  test("a card already being worked on (In progress) keeps its tests; a new test opens a new Todo card", async () => {
    await boot(
      Effect.gen(function* () {
        for (const [i, d] of [3, 4, 5].entries()) yield* flakyLedgerWrite(yield* card(), `a${i}`, report(WOBBLY), day(d));
        const first = (yield* flakyCards())[0];
        expect(first).toBeDefined();
        yield* Cards.move(first?.id ?? "", "in_progress", "a9");
        expect(yield* flakyLedgerWrite(yield* card(), "a4", report(WOBBLY), day(6))).toBeNull();
        for (const [i, d] of [4, 5, 6].entries()) yield* flakyLedgerWrite(yield* card(), `b${i}`, report(OTHER), day(d));
        const cards = yield* flakyCards();
        expect(cards).toHaveLength(2);
        const fresh = cards.find((c) => c.column === "todo");
        expect(flakyCardNames(fresh?.description ?? "")).toEqual([OTHER]);
      }),
    );
  });

  test("a run with no flaky tests writes nothing", async () => {
    await boot(
      Effect.gen(function* () {
        expect(yield* flakyLedgerWrite(yield* card(), "r", { ...report(), flaky: [] }, day(9))).toBeNull();
        expect(yield* flakyCount(projectId, day(9))).toBe(0);
        expect(yield* CardActivity.list("card-1", 10)).toEqual([]);
      }),
    );
  });
});

describe("the card's copy", () => {
  test("the title is clipped to the board's limit; the description stays under its size limit", () => {
    const names = Array.from({ length: 400 }, (_, i) => `phase-${i}.spec.ts › a rather long test title number ${i}`);
    expect(flakyCardTitle(names).length).toBeLessThanOrEqual(120);
    const flakes = names.flatMap((name) =>
      Array.from({ length: 12 }, () => ({
        projectId: "p",
        cardId: "c",
        cardTitle: "Card",
        runId: "r",
        name,
        message: "x".repeat(500),
        sha: SHA,
        at: day(9).toISOString(),
      })),
    );
    const description = flakyCardDescription(names, flakes);
    expect(Buffer.byteLength(description, "utf8")).toBeLessThanOrEqual(CARD_DESCRIPTION_MAX_BYTES);
    expect(description).toContain("Never skip a test, add retries, or raise a timeout to hide it.");
    // The tests cut for size are still named (or counted), not silently dropped.
    expect(description).toMatch(/Also flaky, evidence left out \(the description's size limit\): /);
  });
});
