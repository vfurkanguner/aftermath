/*
 * Regression for phase-9 › accounts-default-seeded (card "main is red: phase-9.spec.ts"): the
 * downgrade helpers undo every migration newer than they are, through `UNDONE_THROUGH_MIGRATION_ID`,
 * and refuse a server whose head is newer. 0082..0088 landed without their undo, so every downgrade
 * stopped at "undoes migrations through 81, the server is at 88".
 *
 * Runs without the app: `node --test e2e/helpers/later-migrations.test.ts`.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { serverHeadMigration, UNDONE_THROUGH_MIGRATION_ID, undoMigrationsSinceAuth } from "./later-migrations.ts";

const names = (db: DatabaseSync, type: string): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all(type) as { name: string }[]).map((r) => r.name);
const columns = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);

test("the helper undoes through the server's head migration", () => {
  assert.equal(UNDONE_THROUGH_MIGRATION_ID, serverHeadMigration());
});

test("0082..0089's objects are undone, so their re-run at boot finds none of them", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, archived_at TEXT, icon TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, archived_at TEXT, pinned_files TEXT);
    CREATE TABLE cards (id TEXT PRIMARY KEY, title TEXT, column_def_id TEXT, acceptance TEXT, acceptance_gate INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, type TEXT, body TEXT, at TEXT);
    CREATE TABLE skill_uses (skill TEXT NOT NULL, at_ms INTEGER NOT NULL);
    CREATE INDEX skill_uses_at ON skill_uses (at_ms, skill);
    CREATE TRIGGER messages_skill_use_ai AFTER INSERT ON messages BEGIN
      INSERT INTO skill_uses (skill, at_ms) VALUES ('x', 0);
    END;
    CREATE TABLE background_jobs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, started_at TEXT NOT NULL);
    CREATE INDEX background_jobs_thread ON background_jobs (thread_id, started_at);
  `);
  const { dropped } = undoMigrationsSinceAuth(db);
  for (const name of [
    "cards.acceptance",
    "cards.acceptance_gate",
    "projects.archived_at",
    "projects.icon",
    "messages_skill_use_ai",
    "skill_uses",
    "threads.archived_at",
    "threads.pinned_files",
    "cards.column_def_id",
    "background_jobs",
  ]) {
    assert.ok(dropped.includes(name), `${name} was not undone`);
  }
  assert.deepEqual(columns(db, "projects"), ["id", "name"]);
  assert.deepEqual(columns(db, "threads"), ["id", "title"]);
  assert.deepEqual(columns(db, "cards"), ["id", "title"]);
  assert.deepEqual(names(db, "table"), ["cards", "messages", "projects", "threads"]);
  assert.deepEqual(names(db, "trigger"), []);
  // Idempotent: a second pass finds nothing left to undo.
  assert.deepEqual(undoMigrationsSinceAuth(db).dropped, []);
});

test("0102..0106's tables, columns, and cards trigger are undone so DELETE FROM cards still works", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, position INTEGER);
    CREATE TABLE cards (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE check_attestations (id TEXT PRIMARY KEY, card_id TEXT);
    CREATE TABLE worktree_slots (id TEXT PRIMARY KEY, card_id TEXT, state TEXT);
    CREATE TRIGGER worktree_slots_release_on_card_delete
      AFTER DELETE ON cards
      BEGIN
        UPDATE worktree_slots SET state = 'idle', card_id = NULL WHERE card_id = OLD.id;
      END;
    CREATE TABLE card_stacks (card_id TEXT PRIMARY KEY);
    CREATE TABLE ci_step_telemetry (id TEXT PRIMARY KEY, card_id TEXT);
    INSERT INTO cards (id, title) VALUES ('c1', 'Card 1');
  `);
  const { dropped } = undoMigrationsSinceAuth(db);
  for (const name of [
    "threads.position",
    "worktree_slots_release_on_card_delete",
    "ci_step_telemetry",
    "card_stacks",
    "worktree_slots",
    "check_attestations",
  ]) {
    assert.ok(dropped.includes(name), `${name} was not undone`);
  }
  assert.deepEqual(columns(db, "threads"), ["id", "title"]);
  assert.deepEqual(names(db, "table"), ["cards", "threads"]);
  assert.deepEqual(names(db, "trigger"), []);
  // Would fail with "error in trigger worktree_slots_release_on_card_delete: no such table: main.worktree_slots" if the trigger stayed.
  db.exec("DELETE FROM cards WHERE id = 'c1'");
  assert.deepEqual(db.prepare("SELECT id FROM cards").all(), []);
});
