/*
 * The Spotlight search index's SQL (phase 10). Pure strings, like `usage-schema.ts`.
 *
 * `search_entries` is the one table the server writes; `search_fts` is an external-content FTS5
 * index over its `title` and `body`, kept in step by three triggers (the `'delete'` command is
 * always given the values that were indexed). Thread and card entries are maintained by triggers
 * on `threads` and `cards`, inside the writing transaction. Turn entries are built by the chunked
 * indexer (`search/indexer.ts`) from `search_queue`, which a trigger on `messages` feeds with the
 * turn of each user message and terminal event. File paths live in `file_paths` with a trigram
 * FTS5 index, refreshed per project from `git ls-files` (`search/file-index.ts`).
 *
 * Two text rules apply at index time:
 *  - the snippet markers U+E000 / U+E001 are stripped from every stored title and body, so stored
 *    text can never forge a hit marker;
 *  - the FTS index holds the text FOLDED by `SEARCH_FOLD` (Turkish dotless ı and dotted İ to `i`,
 *    which `unicode61 remove_diacritics 2` does not fold), while `search_entries` keeps the
 *    original. Each fold is one UTF-16 unit to one letter, so token boundaries and positions are
 *    identical and `snippet()` / `highlight()` mark the original text correctly. Queries are
 *    folded by the same table (`foldSearchText`). Never run the FTS `'rebuild'` command: it would
 *    re-index the unfolded content.
 */
import { SNIPPET_HIT_CLOSE, SNIPPET_HIT_OPEN } from "@aftermath/contracts";

/** Index-time and query-time folds: `[from, to]`, each `from` one UTF-16 code unit. */
export const SEARCH_FOLD: ReadonlyArray<readonly [string, string]> = [
  ["ı", "i"],
  ["İ", "i"],
];

/** The message types whose rows queue their turn for (re-)indexing. */
export const SEARCH_QUEUE_TYPES = [
  "user-message",
  "turn-completed",
  "turn-failed",
  "turn-interrupted",
] as const;

const codePoint = (ch: string): number => ch.codePointAt(0) ?? 0;

/** `expr` folded by `SEARCH_FOLD`, in SQL. */
const foldSql = (expr: string): string =>
  SEARCH_FOLD.reduce((acc, [from, to]) => `replace(${acc}, char(${codePoint(from)}), '${to}')`, expr);

/** `expr` with both snippet markers removed, in SQL. */
export const stripMarkersSql = (expr: string): string =>
  `replace(replace(${expr}, char(${codePoint(SNIPPET_HIT_OPEN)}), ''), char(${codePoint(SNIPPET_HIT_CLOSE)}), '')`;

const MARKERS = new RegExp(`[${SNIPPET_HIT_OPEN}${SNIPPET_HIT_CLOSE}]`, "g");

/** The JS twin of `stripMarkersSql`. */
export const stripMarkers = (text: string): string => text.replace(MARKERS, "");

/** The JS twin of the SQL fold the FTS triggers apply. */
export const foldSearchText = (text: string): string =>
  SEARCH_FOLD.reduce((acc, [from, to]) => acc.replaceAll(from, to), text);

/** ISO `at` to Unix milliseconds (the expression `usage-schema.ts` uses). */
export const atMsSql = (expr: string): string =>
  `CAST(ROUND((julianday(${expr}) - 2440587.5) * 86400000.0) AS INTEGER)`;

const QUEUE_TYPES_SQL = SEARCH_QUEUE_TYPES.map((t) => `'${t}'`).join(", ");

/** One `thread` entry from a `threads`-shaped row `row`. */
const threadEntryUpsert = (row: string) => `INSERT INTO search_entries (kind, ref_id, project_id, thread_id, at_ms, title)
    VALUES ('thread', ${row}.id, ${row}.project_id, ${row}.id, ${atMsSql(`${row}.updated_at`)}, ${stripMarkersSql(`${row}.title`)})
    ON CONFLICT(kind, ref_id) DO UPDATE SET title = excluded.title, at_ms = excluded.at_ms`;

/**
 * One `card` entry from a `cards`-shaped row `row`. Its `thread_id` stays NULL (the card's chat is
 * joined at query time), so deleting that chat never deletes the card's entry.
 */
const cardEntryUpsert = (row: string) => `INSERT INTO search_entries (kind, ref_id, project_id, card_id, at_ms, title, body)
    VALUES ('card', ${row}.id, ${row}.project_id, ${row}.id, ${atMsSql(`${row}.updated_at`)},
      ${stripMarkersSql(`${row}.title`)}, ${stripMarkersSql(`${row}.description`)})
    ON CONFLICT(kind, ref_id) DO UPDATE SET title = excluded.title, body = excluded.body, at_ms = excluded.at_ms`;

const ftsInsert = (row: string) =>
  `INSERT INTO search_fts (rowid, title, body) VALUES (${row}.rowid, ${foldSql(`${row}.title`)}, ${foldSql(`${row}.body`)})`;
const ftsDelete = (row: string) =>
  `INSERT INTO search_fts (search_fts, rowid, title, body) VALUES ('delete', ${row}.rowid, ${foldSql(`${row}.title`)}, ${foldSql(`${row}.body`)})`;

/** Migration `0010_search`, in order. Creates and enqueues only: turn bodies are built after boot. */
export const SEARCH_DDL: ReadonlyArray<string> = [
  `CREATE TABLE search_entries (
    rowid INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    thread_id TEXT,
    turn_id TEXT,
    card_id TEXT,
    at_ms INTEGER,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    UNIQUE (kind, ref_id)
  )`,
  `CREATE INDEX search_entries_thread ON search_entries(thread_id)`,
  `CREATE INDEX search_entries_project_kind ON search_entries(project_id, kind)`,
  `CREATE VIRTUAL TABLE search_fts USING fts5(title, body, content='search_entries', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2', prefix='2 3')`,
  `CREATE TRIGGER search_entries_ai AFTER INSERT ON search_entries BEGIN
    ${ftsInsert("NEW")};
  END`,
  `CREATE TRIGGER search_entries_ad AFTER DELETE ON search_entries BEGIN
    ${ftsDelete("OLD")};
  END`,
  `CREATE TRIGGER search_entries_au AFTER UPDATE OF title, body ON search_entries BEGIN
    ${ftsDelete("OLD")};
    ${ftsInsert("NEW")};
  END`,
  `CREATE TABLE search_queue (
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, turn_id)
  ) WITHOUT ROWID`,
  `CREATE TRIGGER messages_search_ai AFTER INSERT ON messages
  WHEN NEW.type IN (${QUEUE_TYPES_SQL}) BEGIN
    INSERT OR IGNORE INTO search_queue (thread_id, turn_id) VALUES (NEW.thread_id, NEW.turn_id);
  END`,
  `CREATE TRIGGER threads_search_ai AFTER INSERT ON threads BEGIN
    ${threadEntryUpsert("NEW")};
  END`,
  `CREATE TRIGGER threads_search_au AFTER UPDATE OF title ON threads BEGIN
    ${threadEntryUpsert("NEW")};
  END`,
  // Its thread entry, its turn entries and its queued turns (a cascade from a deleted project
  // fires this too).
  `CREATE TRIGGER threads_search_ad AFTER DELETE ON threads BEGIN
    DELETE FROM search_entries WHERE thread_id = OLD.id OR (kind = 'thread' AND ref_id = OLD.id);
    DELETE FROM search_queue WHERE thread_id = OLD.id;
  END`,
  `CREATE TRIGGER cards_search_ai AFTER INSERT ON cards BEGIN
    ${cardEntryUpsert("NEW")};
  END`,
  `CREATE TRIGGER cards_search_au AFTER UPDATE OF title, description ON cards BEGIN
    ${cardEntryUpsert("NEW")};
  END`,
  `CREATE TRIGGER cards_search_ad AFTER DELETE ON cards BEGIN
    DELETE FROM search_entries WHERE kind = 'card' AND ref_id = OLD.id;
  END`,
  `CREATE TABLE file_paths (
    rowid INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    path TEXT NOT NULL,
    UNIQUE (project_id, path)
  )`,
  `CREATE VIRTUAL TABLE file_paths_fts USING fts5(path, content='file_paths', content_rowid='rowid', tokenize='trigram')`,
  `CREATE TRIGGER file_paths_ai AFTER INSERT ON file_paths BEGIN
    INSERT INTO file_paths_fts (rowid, path) VALUES (NEW.rowid, NEW.path);
  END`,
  `CREATE TRIGGER file_paths_ad AFTER DELETE ON file_paths BEGIN
    INSERT INTO file_paths_fts (file_paths_fts, rowid, path) VALUES ('delete', OLD.rowid, OLD.path);
  END`,
  `CREATE TRIGGER file_paths_au AFTER UPDATE OF path ON file_paths BEGIN
    INSERT INTO file_paths_fts (file_paths_fts, rowid, path) VALUES ('delete', OLD.rowid, OLD.path);
    INSERT INTO file_paths_fts (rowid, path) VALUES (NEW.rowid, NEW.path);
  END`,
  `CREATE TABLE file_index_state (
    project_id TEXT PRIMARY KEY,
    refreshed_ms INTEGER NOT NULL,
    truncated INTEGER NOT NULL
  )`,
  // A removed project's path list goes with it.
  `CREATE TRIGGER projects_search_ad AFTER DELETE ON projects BEGIN
    DELETE FROM file_paths WHERE project_id = OLD.id;
    DELETE FROM file_index_state WHERE project_id = OLD.id;
  END`,
  // Back-fill. Threads and cards are small: inserted directly (the entry trigger indexes them).
  `INSERT INTO search_entries (kind, ref_id, project_id, thread_id, at_ms, title)
    SELECT 'thread', id, project_id, id, ${atMsSql("updated_at")}, ${stripMarkersSql("title")} FROM threads`,
  `INSERT INTO search_entries (kind, ref_id, project_id, card_id, at_ms, title, body)
    SELECT 'card', id, project_id, id, ${atMsSql("updated_at")}, ${stripMarkersSql("title")}, ${stripMarkersSql("description")}
    FROM cards`,
  // Stored turns are only queued (index-only on `messages_type_thread_turn`); the indexer builds
  // them after server-ready, in chunks.
  `INSERT OR IGNORE INTO search_queue (thread_id, turn_id)
    SELECT DISTINCT thread_id, turn_id FROM messages WHERE type IN (${QUEUE_TYPES_SQL})`,
];
