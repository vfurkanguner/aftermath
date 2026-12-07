// node scripts/board-test-wait.mjs [--db <aftermath.db>] [--since <ISO>] [--until <ISO>] [--runs]
//
// How long approved cards waited for their test run: from the review run that approved the card
// (its `ended_at`) to the card's next test run's `started_at`, for every test run that started in
// the window. The owner rule (2026-12-07: up to 3 test runs at once) is measured with it: run it
// over a busy day before the change and a busy day after (the database keeps both). A test run
// with no review run before it (the owner moved the card to Test) counts from its own request.
//
// Default database: the app's (`~/Library/Application Support/Aftermath/aftermath.db`), read only.
// Prints the count, median, 90th percentile and longest wait; `--runs` lists each run too.
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * @param {Array<{cardId: string, kind: string, state: string, requestedAt: string, startedAt: string|null, endedAt: string|null}>} runs
 *   every run of the cards concerned, any order
 * @returns {Array<{cardId: string, from: string, startedAt: string, waitMs: number, since: "review"|"request"}>}
 */
export function testWaits(runs, { since = null, until = null } = {}) {
  const byCard = new Map();
  for (const r of runs) {
    const list = byCard.get(r.cardId) ?? [];
    list.push(r);
    byCard.set(r.cardId, list);
  }
  const out = [];
  for (const [cardId, list] of byCard) {
    for (const t of list) {
      if (t.kind !== "test" || t.startedAt === null) continue;
      if (since !== null && t.startedAt < since) continue;
      if (until !== null && t.startedAt >= until) continue;
      // The review that approved the card: the last completed review that ended by this request.
      const review = list
        .filter((r) => r.kind === "review" && r.state === "completed" && r.endedAt !== null && r.endedAt <= t.requestedAt)
        .sort((a, b) => (a.endedAt < b.endedAt ? -1 : 1))
        .at(-1);
      const from = review?.endedAt ?? t.requestedAt;
      out.push({
        cardId,
        from,
        startedAt: t.startedAt,
        waitMs: Math.max(0, Date.parse(t.startedAt) - Date.parse(from)),
        since: review === undefined ? "request" : "review",
      });
    }
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

/** Count, median, 90th percentile and longest wait (ms); nulls when there are none. */
export function waitSummary(waits) {
  const ms = waits.map((w) => w.waitMs).sort((a, b) => a - b);
  const at = (q) => (ms.length === 0 ? null : ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)]);
  return { count: ms.length, medianMs: at(0.5), p90Ms: at(0.9), maxMs: ms.at(-1) ?? null };
}

const minutes = (ms) => (ms === null ? "-" : `${(ms / 60_000).toFixed(1)} min`);

async function main(argv) {
  const opts = { db: join(homedir(), "Library", "Application Support", "Aftermath", "aftermath.db"), since: null, until: null, runs: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") opts.db = argv[++i];
    else if (a === "--since") opts.since = argv[++i];
    else if (a === "--until") opts.until = argv[++i];
    else if (a === "--runs") opts.runs = true;
    else throw new Error(`unknown argument ${a}`);
  }
  const { DatabaseSync } = await import("node:sqlite");
  let db;
  try {
    db = new DatabaseSync(opts.db, { readOnly: true });
  } catch (e) {
    // A card's sandbox cannot read the app's data dir: run this from your own terminal.
    console.error(`board-test-wait: cannot open ${opts.db} (${e?.message ?? e}); pass --db, or run it outside a sandbox`);
    process.exit(2);
  }
  try {
    const rows = db
      .prepare(
        `SELECT card_id AS cardId, kind, state, requested_at AS requestedAt, started_at AS startedAt, ended_at AS endedAt
           FROM card_runs
          WHERE card_id IN (SELECT card_id FROM card_runs WHERE kind = 'test' AND started_at IS NOT NULL)`,
      )
      .all();
    const waits = testWaits(rows, opts);
    const s = waitSummary(waits);
    console.log(
      `test runs started: ${s.count}; wait from approval: median ${minutes(s.medianMs)}, p90 ${minutes(s.p90Ms)}, longest ${minutes(s.maxMs)}`,
    );
    if (opts.runs) for (const w of waits) console.log(`  ${w.startedAt}  ${minutes(w.waitMs)}  (from ${w.since})  card ${w.cardId}`);
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main(process.argv.slice(2));
