import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Several repositories in one project. Each one after the project's own folder is a `projects` row
 * too, so every Git call, lock and worktree works on it by its id; `repo_only` ones are in no list
 * of projects. A thread's worktree in one of them is a `worktrees` row of that repository, held by
 * `repo_thread_id` (`thread_id` stays the thread's own folder's).
 */
export const PROJECT_REPOS_DDL = `CREATE TABLE IF NOT EXISTS project_repos (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (project_id, repo_id)
  )`;

/** Migration `0110_project_repos`. Idempotent. */
export const projectReposMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(PROJECT_REPOS_DDL);
  yield* sql.unsafe("CREATE INDEX IF NOT EXISTS project_repos_repo ON project_repos (repo_id)");
  const add = (table: string, name: string, type: string) =>
    Effect.gen(function* () {
      const columns = yield* sql.unsafe<{ name: string }>(`PRAGMA table_info(${table})`);
      if (!columns.some((c) => c.name === name)) yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    });
  yield* add("projects", "repo_only", "INTEGER NOT NULL DEFAULT 0");
  yield* add("worktrees", "repo_thread_id", "TEXT REFERENCES threads(id) ON DELETE SET NULL");
  yield* sql.unsafe("CREATE UNIQUE INDEX IF NOT EXISTS worktrees_repo_thread ON worktrees (repo_thread_id, project_id) WHERE repo_thread_id IS NOT NULL");
});
