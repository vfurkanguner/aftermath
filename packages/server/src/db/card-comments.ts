import { type AgentId, type CardComment, type CardCommentAuthor, CARD_COMMENTS_SHOWN } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Comments on cards (`card_comments`, 0068, 2026-12-13): people and agents comment on a card.
 * `mentions` is a JSON array (`commentMentions`). A comment that mentions the card's agent (or its
 * reviewer) waits for that agent's next run: `agent_sent_at` / `reviewer_sent_at` mark it sent,
 * so each run gets it once. A card's comments go with it (ON DELETE CASCADE).
 */

export const CARD_COMMENTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS card_comments (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    parent_id TEXT,
    author_kind TEXT NOT NULL,
    author_name TEXT,
    agent TEXT,
    role TEXT,
    body TEXT NOT NULL,
    commit_sha TEXT,
    commit_subject TEXT,
    mentions TEXT NOT NULL DEFAULT '[]',
    agent_sent_at TEXT,
    reviewer_sent_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS card_comments_card ON card_comments (card_id, created_at)`,
];

/** Migration `0068_card_comments`. Idempotent. */
export const cardCommentsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CARD_COMMENTS_DDL) yield* sql.unsafe(statement);
});

interface Row {
  readonly id: string;
  readonly card_id: string;
  readonly parent_id: string | null;
  readonly author_kind: string;
  readonly author_name: string | null;
  readonly agent: string | null;
  readonly role: string | null;
  readonly body: string;
  readonly commit_sha: string | null;
  readonly commit_subject: string | null;
  readonly mentions: string;
  readonly created_at: string;
}

const authorOf = (r: Row): CardCommentAuthor => {
  if (r.author_kind === "agent") {
    return { kind: "agent", agent: (r.agent ?? "claude") as AgentId, role: r.role === "reviewer" ? "reviewer" : "agent" };
  }
  if (r.author_kind === "person") return { kind: "person", name: r.author_name ?? "" };
  return { kind: "owner" };
};

const mentionsOf = (json: string): ReadonlyArray<string> => {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
};

const toComment = (r: Row): CardComment => ({
  id: r.id,
  parentId: r.parent_id,
  author: authorOf(r),
  body: r.body,
  commit: r.commit_sha === null ? null : { sha: r.commit_sha, subject: r.commit_subject },
  mentions: mentionsOf(r.mentions),
  at: r.created_at,
});

export interface NewComment {
  readonly id: string;
  readonly cardId: string;
  readonly parentId: string | null;
  readonly author: CardCommentAuthor;
  readonly body: string;
  readonly commitSha: string | null;
  readonly commitSubject: string | null;
  readonly mentions: ReadonlyArray<string>;
  readonly at: string;
}

export const insert = (c: NewComment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const a = c.author;
    yield* sql`INSERT INTO card_comments
      (id, card_id, parent_id, author_kind, author_name, agent, role, body, commit_sha, commit_subject, mentions, created_at)
      VALUES (${c.id}, ${c.cardId}, ${c.parentId}, ${a.kind}, ${a.kind === "person" ? a.name : null},
        ${a.kind === "agent" ? a.agent : null}, ${a.kind === "agent" ? a.role : null}, ${c.body},
        ${c.commitSha}, ${c.commitSubject}, ${JSON.stringify(c.mentions)}, ${c.at})`;
  }).pipe(Effect.orDie);

/** One comment of the card, or null. */
export const get = (cardId: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM card_comments WHERE card_id = ${cardId} AND id = ${id}`;
    const row = rows[0];
    return row === undefined ? null : toComment(row);
  }).pipe(Effect.orDie);

/** The card's newest `CARD_COMMENTS_SHOWN` comments, oldest first. */
export const list = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM (
        SELECT *, rowid AS seq FROM card_comments WHERE card_id = ${cardId}
        ORDER BY created_at DESC, rowid DESC LIMIT ${CARD_COMMENTS_SHOWN}
      ) ORDER BY created_at ASC, seq ASC`;
    return rows.map(toComment);
  }).pipe(Effect.orDie);

export type MentionTarget = "agent" | "reviewer";

/**
 * Whether a comment may reach `target`'s prompt. The review is independent: the card's own
 * agent's comments never reach a review run (as its progress note never does), even when they
 * mention @reviewer. People's comments do. No agent gets its own words back either (an agent
 * quoting "@Claude asked me to…" would otherwise read it as a new request, run after run).
 */
export const reachesTarget = (c: CardComment, target: MentionTarget): boolean =>
  // So an agent's comment reaches only the card's agent, and only when the reviewer wrote it.
  c.author.kind !== "agent" || (target === "agent" && c.author.role === "reviewer");

/** The comments that mention `target`, may reach it (`reachesTarget`) and were not sent to it yet, oldest first. */
export const unsent = (cardId: string, target: MentionTarget) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pattern = `%"${target}"%`;
    const rows =
      target === "agent"
        ? yield* sql<Row>`SELECT * FROM card_comments WHERE card_id = ${cardId} AND agent_sent_at IS NULL
            AND mentions LIKE ${pattern} ORDER BY created_at ASC, rowid ASC`
        : yield* sql<Row>`SELECT * FROM card_comments WHERE card_id = ${cardId} AND reviewer_sent_at IS NULL
            AND mentions LIKE ${pattern} ORDER BY created_at ASC, rowid ASC`;
    return rows.map(toComment).filter((c) => c.mentions.includes(target) && reachesTarget(c, target));
  }).pipe(Effect.orDie);

/** Marks the comments sent to `target` (a run that got them started): each run gets them once. */
export const markSent = (ids: ReadonlyArray<string>, target: MentionTarget, at: string) =>
  Effect.gen(function* () {
    if (ids.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const encoded = JSON.stringify(ids);
    if (target === "agent") {
      yield* sql`UPDATE card_comments SET agent_sent_at = ${at} WHERE id IN (SELECT value FROM json_each(${encoded}))`;
    } else {
      yield* sql`UPDATE card_comments SET reviewer_sent_at = ${at} WHERE id IN (SELECT value FROM json_each(${encoded}))`;
    }
  }).pipe(Effect.orDie);
