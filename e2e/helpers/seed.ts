import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const DB_FILE = "aftermath.db";
const AGENT = "claude";
const MODEL = "default";
const PERMISSION_MODE = "auto";
const SEEDED_TITLE = "Long seeded thread";
const OPEN_TURN_TEXT = "turn open";
/** The scripted agent names a fresh session `scripted-<turn that opened it>`. */
const SESSION_PREFIX = "scripted-";
const USAGE = { inputTokens: 10, outputTokens: 20, costUsd: null } as const;
/** Seeded turns are spaced a minute apart, ending now. */
const TURN_SPACING_MS = 60_000;
const NUMBER_WIDTH = 3;
const LIST_ITEMS = 4;
const SEED_SENTENCE =
  "This seeded reply stands in for a real one, with enough prose to wrap over several lines in a narrow panel";

/** The owner's database holds 12-character deltas; the seed keeps that granularity on purpose. */
export const LONG_THREAD_SEED = { turns: 500, replyChars: 1600, deltaChars: 12, mediaEvery: 10 } as const;

export type SeedOptions = {
  projectId: string;
  turns: number;
  replyChars: number;
  deltaChars: number;
  mediaEvery: number;
  /** The usage event body of every turn (default: the pre-5b `USAGE`). */
  usage?: Record<string, unknown>;
};

const nnn = (n: number): string => String(n).padStart(NUMBER_WIDTH, "0");
/** The user message of turn `n` (`turn 001`). */
export const turnText = (n: number): string => `turn ${nnn(n)}`;
/** The `h2` of reply `n` (`Reply 500`). */
export const replyHeading = (n: number): string => `Reply ${nnn(n)}`;

/** Deterministic markdown: `## Reply NNN`, a paragraph, a 4-item list, a 6-line `ts` fence; media every few. */
export function replyText(n: number, replyChars: number, mediaPath: string | null): string {
  const list = Array.from({ length: LIST_ITEMS }, (_, i) => `- Point ${i + 1} of reply ${nnn(n)}`).join("\n");
  const fence = [
    "```ts",
    `export const reply${nnn(n)} = (x: number): number => {`,
    `  const base = ${n};`,
    "  const doubled = x * 2;",
    "  const sum = doubled + base;",
    "  return sum > 0 ? sum : -sum;",
    "};",
    "```",
  ].join("\n");
  const media = mediaPath === null ? "" : `\n\nScreenshot: \`${mediaPath}\``;
  const fixed = `## ${replyHeading(n)}\n\n\n\n${list}\n\n${fence}${media}\n`;
  let paragraph = `Reply ${nnn(n)}.`;
  while (fixed.length + paragraph.length < replyChars) paragraph += ` ${SEED_SENTENCE} (${nnn(n)}).`;
  paragraph = paragraph.slice(0, Math.max(0, replyChars - fixed.length)).replace(/\s+\S*$/, "") + ".";
  return `## ${replyHeading(n)}\n\n${paragraph}\n\n${list}\n\n${fence}${media}\n`;
}

const chunk = (text: string, size: number): string[] => {
  const points = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < points.length; i += size) parts.push(points.slice(i, i + size).join(""));
  return parts;
};

/** The one project's id, read-only (WAL lets the app keep running). */
export function onlyProjectId(dataDir: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db.prepare("SELECT id FROM projects").all() as { id: string }[];
    if (rows.length !== 1) throw new Error(`expected one project, found ${rows.length}`);
    return rows[0]!.id;
  } finally {
    db.close();
  }
}

/**
 * Writes one thread and every `messages` row of `turns` completed turns, in one transaction,
 * in exactly the `EventBody` JSON the engine writes. The app must be closed.
 * Every `mediaEvery`-th reply names `seedMediaRepo`'s image (`shots/screen.png`) in inline code.
 */
export function seedLongThread(dataDir: string, opts: SeedOptions): { threadId: string; rows: number } {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const project = db.prepare("SELECT path FROM projects WHERE id = ?").get(opts.projectId) as
      | { path: string }
      | undefined;
    if (project === undefined) throw new Error("seedLongThread: project not found");
    const threadId = randomUUID();
    const end = Date.now();
    const start = end - opts.turns * TURN_SPACING_MS;
    const iso = (ms: number) => new Date(ms).toISOString();
    const insertMessage = db.prepare(
      "INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let seq = 0;
    const put = (turnId: string, body: { type: string } & Record<string, unknown>, at: string) => {
      insertMessage.run(threadId, ++seq, turnId, body.type, JSON.stringify(body), at);
    };
    const turnIds = Array.from({ length: opts.turns }, () => randomUUID());
    // Like the scripted agent: the first turn opens the session, every later turn resumes it.
    const sessionId = `${SESSION_PREFIX}${turnIds[0] ?? threadId}`;
    db.exec("BEGIN");
    try {
      db.prepare(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(threadId, opts.projectId, SEEDED_TITLE, AGENT, MODEL, PERMISSION_MODE, sessionId, iso(start), iso(end));
      for (let n = 1; n <= opts.turns; n++) {
        const turnId = turnIds[n - 1]!;
        const at = iso(start + n * TURN_SPACING_MS);
        const mediaPath = n % opts.mediaEvery === 0 ? `${project.path}/shots/screen.png` : null;
        put(turnId, { type: "user-message", text: turnText(n) }, at);
        put(turnId, { type: "turn-started", agent: AGENT, model: MODEL, permissionMode: PERMISSION_MODE }, at);
        put(turnId, { type: "session", sessionId }, at);
        const partId = `${turnId}-text-0`;
        for (const text of chunk(replyText(n, opts.replyChars, mediaPath), opts.deltaChars)) {
          put(turnId, { type: "text-delta", partId, text }, at);
        }
        put(turnId, { type: "usage", ...(opts.usage ?? USAGE) }, at);
        put(turnId, { type: "turn-completed" }, at);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { threadId, rows: seq };
  } finally {
    db.close();
  }
}

/**
 * Appends a turn the engine started but never ended (its `user-message` and `turn-started`,
 * written together as the engine does), so the next boot has a recovery to run. The app must be closed.
 */
export function seedOpenTurn(dataDir: string, threadId: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    const next = db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE thread_id = ?")
      .get(threadId) as { next: number };
    const turnId = randomUUID();
    const at = new Date().toISOString();
    const insert = db.prepare(
      "INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    db.exec("BEGIN");
    try {
      const userMessage = { type: "user-message", text: OPEN_TURN_TEXT };
      const started = { type: "turn-started", agent: AGENT, model: MODEL, permissionMode: PERMISSION_MODE };
      insert.run(threadId, Number(next.next), turnId, userMessage.type, JSON.stringify(userMessage), at);
      insert.run(threadId, Number(next.next) + 1, turnId, started.type, JSON.stringify(started), at);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return turnId;
  } finally {
    db.close();
  }
}
