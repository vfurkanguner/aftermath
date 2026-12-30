import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

/*
 * The downgrade helpers (phase 4b/5b/9/10/13) bring a database back to an earlier migration by
 * undoing that migration and deleting its ledger rows and every later one. Every later migration
 * then runs again at boot, so its objects must be gone too, or the re-run fails ("table already
 * exists") and the app stops at "engine didn’t start". This undoes the migrations added after
 * those helpers were written, newest first, on an open database:
 *
 * - 0115_forge_accounts: `forge_accounts`;
 * - 0114_more_agents: nothing (its rows are added only when absent);
 * - 0113_push_live: the triggers `push_live_device_ended` and `push_live_account_ended`, then `push_live`;
 * - 0112_thread_pulls: `thread_pulls`;
 * - 0111_project_repos: the index `worktrees_repo_thread`, then `project_repos` (its index goes with it),
 *   `projects.repo_only`, `worktrees.repo_thread_id`;
 * - 0110_automation_events: `automation_arrivals` (its columns on `scheduled_tasks` go with that table);
 * - 0109_background_job_port: `background_jobs.port`;
 * - 0108_design_stickies: `design_stickies` (its column on `artifact_shares` goes with that table);
 * - 0107_thread_move_start: nothing (its columns on `thread_moves` are added only when absent);
 * - 0101_card_keep_sandboxed: `cards.keep_sandboxed`;
 * - 0100_artifact_shares: `artifact_shares`;
 * - 0099_design_comments: `design_comment_messages`, `design_comments`, `design_followers` (their
 *   indexes go with them);
 * - 0098_artifacts: `artifact_versions`, then `artifacts` (their indexes go with them);
 * - 0097_thread_shared: `threads.created_by`, `threads.shared_at`;
 * - 0095_thread_triage: `threads.triage`;
 * - 0094_thread_handoff: `threads.handoff_pending`;
 * - 0093_thread_effort: `threads.effort`;
 * - 0089_card_acceptance: `cards.acceptance`, `cards.acceptance_gate`;
 * - 0088_project_archive_icon: `projects.archived_at`, `projects.icon`;
 * - 0087_skill_uses: the trigger `messages_skill_use_ai`, then `skill_uses` (its index goes with
 *   it; its re-run back-fills only into a table it creates);
 * - 0086_chat_details: `threads.archived_at`, `threads.pinned_files`;
 * - 0085_card_column_def: `cards.column_def_id`;
 * - 0084_card_needs_decision: a `cards` rebuild only (the attention CHECK gains `needs-decision`),
 *   left alone as 0049's is: its re-run skips a table that already has it;
 * - 0083_background_jobs: `background_jobs` (its indexes go with it);
 * - 0082_muse_default: nothing (its `muse-default` account row and setting are inserted with
 *   `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`, as 0074's and 0078's);
 * - 0081_card_keys: the indexes `cards_project_number` and `projects_card_key`, then `cards.number`,
 *   `projects.card_key`, `projects.next_card_number`;
 * - 0080_session_search: the trigger `projects_outside_session_index_ad`, the outside-session rows of
 *   `search_entries` (kinds `outside-session`, `outside-turn`), then `outside_session_index` (its
 *   index goes with it);
 * - 0079_agent_credential: `agent_credential`;
 * - 0078_antigravity_default: nothing (its `antigravity-default` account row and setting are
 *   inserted with `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`, as 0074's);
 * - 0077_guest_links: `guest_messages`, then `guest_links` (their indexes go with them);
 * - 0076_card_account_attribution: nothing (its re-run adds `cards.created_by_account_id` and
 *   `cards.created_by_account_name` only where they are missing);
 * - 0075_account_api_keys: `account_api_keys`;
 * - 0074_codex_default: nothing (its `codex-default` account row and setting are inserted with
 *   `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`, so its re-run keeps what it finds);
 * - 0073_grant_permissions: `remote_grants.permissions`, `remote_accounts.team_member` (they go
 *   with those remote tables, below; its re-run adds a column only where it is missing);
 * - 0072_problem_report_stale: `problem_reports.stale` (it goes with 0064's table, below, when
 *   that is dropped too);
 * - 0071_card_source: the index `cards_source_key`, then `cards.source`, `cards.source_key`,
 *   `cards.source_url`;
 * - 0070_test_quarantine: `test_quarantine`;
 * - 0069_main_test_results: `main_test_results`;
 * - 0068_card_comments: `card_comments` (its index goes with it);
 * - 0067_project_environments: `project_environments`;
 * - 0066_machines: `paired_hosts.machine_kind`, `paired_hosts.last_seen_at` (they go with that
 *   remote table, below);
 * - 0065_card_fields: `cards.priority`, `cards.card_type`, `cards.bug_proof`;
 * - 0064_problem_reports: `problem_reports` (its index goes with it);
 * - 0063_outcomes: `review_findings` (its index goes with it) and `main_red_events`;
 * - 0062_card_risk: `cards.risk`, `cards.risk_raised`;
 * - 0061_auth_account: an `auth_binding` rebuild only (its method CHECK gains `account`), like
 *   0054's: the table goes with 0016's `auth_*` tables below, and the rebuild re-runs on any
 *   `auth_binding` it finds;
 * - 0060_card_prechecks: `card_prechecks` (its indexes go with it);
 * - 0059_board_reports: `board_reports` (its index goes with it);
 * - 0058_card_metrics: the `cards_transitions_*` triggers on `cards`, then `card_metrics` and
 *   `card_transitions` (their indexes go with them);
 * - 0057_notes: `notes` (its index goes with it);
 * - 0056_goal_plans: the table `goal_plans` (its index goes with it);
 * - 0055_goal_cards: the index `cards_parent`, then `cards.parent_id`;
 * - 0054_auth_methods: an `auth_binding` rebuild only (its method CHECK gains `apple` and
 *   `magic-link`); the table goes with 0016's `auth_*` tables below, and the rebuild re-runs on any
 *   `auth_binding` it finds;
 * - 0053_follow_up_kinds: `cards.kind`, `cards.follow_up_keys`, `cards.follow_up_of`
 *   (`scheduled_tasks.action` goes with 0039's table);
 * - 0052_test_flakes: `test_flakes` (its index goes with it);
 * - 0051_project_mcp_servers: `project_mcp_servers`;
 * - 0050_thread_move_follow_ups: `thread_moves.worktree_id`, `thread_moves.peer_abort` (they go
 *   with `thread_moves`, 0048's);
 * - 0049_card_main_conflict: a `cards` rebuild only (the attention CHECK gains `main-conflict`),
 *   left alone as 0045's and 0046's are: its re-run skips a table that already has it;
 * - 0048_thread_move: `thread_moves`, then `threads.move_state`, `threads.moved_to`,
 *   `threads.agent_note`;
 * - 0047_push: the triggers `push_device_ended` and `push_account_ended`, then `push_registrations`
 *   (its index goes with it) and `push_prefs`;
 * - 0046_merge_column, 0045_card_cancelled: `cards` rebuilds only (the column CHECK gains `merge`,
 *   the attention CHECK `cancelled`), left alone as 0024's and 0028's are: their re-runs skip a
 *   table that already has them, and 0046's move of queued Done cards into Merge finds nothing;
 * - 0044_run_reviewed_fingerprint: `card_runs.reviewed_fingerprint`;
 * - 0043_noise_keys, 0042_iphone_devices: `device_push_keys`; their `paired_devices` and
 *   `paired_hosts` columns (and the index `paired_devices_noise_pub`) go with those remote tables;
 * - 0041_mcp_app_views: `mcp_app_views`;
 * - 0040_card_harness: `cards.harness_reason`, `cards.harness_count`, `cards.sandbox_skips` (its
 *   `cards` rebuild, the attention CHECK, is left alone like the others);
 * - 0039_scheduled_tasks: `scheduled_task_runs`, `scheduled_tasks`, then `threads.scheduled_task_id`,
 *   `threads.unattended`, `threads.max_turns`, `cards.created_by_label`, `cards.created_by_task_run`;
 * - 0038_scm_undo: `scm_undo`;
 * - 0037_outside_sessions: the index `threads_origin_session`, then `threads.origin`,
 *   `threads.origin_session_id`, `messages.imported`;
 * - 0036_card_merge: `cards.merge_state`, `cards.merge_reason`, `cards.merge_queued_at`,
 *   `cards.merge_queued_by`, `cards.merged_sha`;
 * - 0035_git_ref_moves: `git_ref_moves` (and its index `git_ref_moves_by_project`);
 * - 0034_run_stop: `card_runs.stop_requested_at`;
 * - 0033_run_rate_limit_streak: `card_runs.rate_limit_streak`;
 * - 0032_run_resume: `card_runs.caller`, `card_runs.starter_account_id`, `card_runs.resumed_at`;
 * - 0031_card_progress: `cards.progress`;
 * - 0030_run_retry: `card_runs.failure_class`, `card_runs.retry_count`, `card_runs.not_before`;
 * - 0029_card_non_owner_author: `cards.non_owner_author`;
 * - 0028_card_attention_gates: `cards.rule_files_accepted`. Its `cards` rebuild (the widened
 *   attention CHECK) is left alone, as 0024's is: the re-run skips a table that already has the
 *   new flags, and `downgradeTo0012` rebuilds `cards` to an older shape itself;
 * - 0027_card_dependencies: `cards.depends_on`;
 * - 0026_card_run_approval: `card_runs.approval`;
 * - 0025_card_subchats: `threads.hidden_at`, `threads.parent_thread_id` (and its index
 *   `threads_parent`);
 * - 0024_kanban_pipeline: `card_runs.thread_id` (and its index `card_runs_by_thread`),
 *   `card_runs.review_report`. Its `cards` rebuild (`auto_rounds`, the two new attention flags) is
 *   left alone: the re-run is idempotent (it rebuilds `cards` only when the table lacks them), and a
 *   helper that rebuilds `cards` to an older shape (`downgradeTo0012`) drops them itself;
 * - 0023_thread_pins: `threads.pinned_at`;
 * - 0022_project_allowed_paths: `project_allowed_paths`;
 * - 0021_message_queue: `queued_messages`, `queue_pauses`;
 * - 0020_remote_activity: `remote_activity`;
 * - 0019_actor: `messages.actor`, `card_activity.actor`, `terminal_opens`;
 * - 0018_attachment_account: `attachments.account_id`;
 * - 0017_remote: the remote-access tables;
 * - 0016_auth: the `auth_*` tables (Better Auth's and Aftermath's own).
 *
 * Idempotent: a database without them is left as it is.
 */

/** The newest migration this helper undoes (`0115_forge_accounts`). */
export const UNDONE_THROUGH_MIGRATION_ID = 115;
const MIGRATIONS_SOURCE = fileURLToPath(new URL("../../packages/server/src/db/migrations.ts", import.meta.url));

/** The server's head migration: the newest `"00NN_name":` key of its migration list. */
export const serverHeadMigration = (): number =>
  Math.max(...[...readFileSync(MIGRATIONS_SOURCE, "utf8").matchAll(/^\s*"(\d{4})_[a-z0-9_]+":/gm)].map((m) => Number(m[1])));

const REMOTE_TABLES = ["remote_audit", "paired_hosts", "paired_devices", "remote_grants", "remote_accounts", "remote_host"] as const;
const AUTH_TABLE_PREFIX = "auth\\_%";

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).some((c) => c.name === column);

export function undoMigrationsSinceAuth(db: DatabaseSync): { dropped: string[] } {
  // A migration newer than this helper knows would be re-run over its own objects and stop the
  // boot with a confusing "engine didn’t start": say exactly what to add instead.
  const head = serverHeadMigration();
  if (head !== UNDONE_THROUGH_MIGRATION_ID) {
    throw new Error(
      `later-migrations.ts undoes migrations through ${UNDONE_THROUGH_MIGRATION_ID}, the server is at ${head}: add the new migration's undo (and bump UNDONE_THROUGH_MIGRATION_ID)`,
    );
  }
  const dropped: string[] = [];
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  const dropColumns = (columns: ReadonlyArray<readonly [string, string]>): void => {
    for (const [table, column] of columns) {
      if (!hasTable(table) || !hasColumn(db, table, column)) continue;
      db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
      dropped.push(`${table}.${column}`);
    }
  };
  const dropIndexes = (indexes: ReadonlyArray<string>): void => {
    for (const idx of indexes) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(idx) === undefined) continue;
      db.exec(`DROP INDEX "${idx}"`);
      dropped.push(idx);
    }
  };
  const dropTriggers = (triggers: ReadonlyArray<string>): void => {
    for (const trg of triggers) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trg) === undefined) continue;
      db.exec(`DROP TRIGGER "${trg}"`);
      dropped.push(trg);
    }
  };
  // 0113: before the tables its triggers are on.
  dropTriggers(["push_live_device_ended", "push_live_account_ended"]);
  // 0111: a project's other repositories.
  dropIndexes(["worktrees_repo_thread"]);
  dropColumns([["projects", "repo_only"], ["worktrees", "repo_thread_id"]]);
  // 0106: `threads.position` (manual thread order).
  dropColumns([["threads", "position"]]);
  // 0105, 0104, 0103, 0102: Board Workflow v2.1 trigger & tables (drop the `cards` trigger BEFORE `worktree_slots`).
  dropTriggers(["worktree_slots_release_on_card_delete"]);
  for (const table of ["ci_step_telemetry", "card_stacks", "worktree_slots", "check_attestations"]) {
    if (!hasTable(table)) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  // 0101: a column of `cards`.
  dropColumns([["cards", "keep_sandboxed"]]);
  // 0100, 0099, then 0098: each table before the one it references.
  for (const table of ["forge_accounts", "push_live", "thread_pulls", "project_repos", "automation_arrivals", "design_stickies", "artifact_shares", "design_comment_messages", "design_comments", "design_followers", "artifact_versions", "artifacts"]) {
    if (!hasTable(table)) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  // 0097, 0095, 0094 and 0093.
  dropColumns([
    ["threads", "created_by"],
    ["threads", "shared_at"],
    ["threads", "triage"],
    ["threads", "handoff_pending"],
    ["threads", "effort"],
  ]);
  // 0092: project-free General workspace (`projects.kind` + partial unique index).
  dropIndexes(["projects_one_general"]);
  dropColumns([["projects", "kind"]]);
  // 0091: perf indexes, materialized `threads.last_seq`/`last_turn_errored`, and `usage_models.turn_id`.
  dropTriggers([
    "messages_thread_last_seq_ai",
    "messages_thread_last_errored_ai",
    "messages_thread_state_ad",
    "usage_models_turn_id_ai",
  ]);
  dropIndexes([
    "card_runs_turn_id",
    "card_runs_card_kind_seq",
    "card_runs_ended_at",
    "threads_agent_session",
    "card_transitions_card_field_value_at",
    "cards_created_by_thread",
    "cards_created_by_task_run",
    "cards_project_source_url",
    "review_findings_source_card",
    "usage_models_at",
    "usage_models_account_at",
  ]);
  dropColumns([
    ["threads", "last_seq"],
    ["threads", "last_turn_errored"],
    ["usage_models", "turn_id"],
  ]);
  // 0090: loops columns on `scheduled_tasks` and `scheduled_task_runs`.
  dropIndexes(["scheduled_tasks_loop_thread"]);
  dropColumns([
    ["scheduled_tasks", "loop_thread_id"],
    ["scheduled_tasks", "loop_mode"],
    ["scheduled_tasks", "loop_expires_at"],
    ["scheduled_tasks", "loop_reason"],
    ["scheduled_tasks", "loop_ended_reason"],
    ["scheduled_task_runs", "no_change"],
  ]);
  // 0089: two columns of `cards` (acceptance tests and the owner's gate on them).
  dropColumns([["cards", "acceptance"], ["cards", "acceptance_gate"]]);
  // 0088: two columns of `projects` (board archive and icon).
  dropColumns([["projects", "archived_at"], ["projects", "icon"]]);
  // 0087: the trigger on `messages`, then its table (its index goes with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_skill_use_ai'").get() !== undefined) {
    db.exec('DROP TRIGGER "messages_skill_use_ai"');
    dropped.push("messages_skill_use_ai");
  }
  if (hasTable("skill_uses")) {
    db.exec('DROP TABLE "skill_uses"');
    dropped.push("skill_uses");
  }
  // 0086, 0085: plain columns (no index names them).
  dropColumns([["threads", "archived_at"], ["threads", "pinned_files"], ["cards", "column_def_id"]]);
  // 0084: nothing (a `cards` rebuild its re-run skips).
  // 0096 and 0083: the table (its columns and indexes go with it).
  if (hasTable("background_jobs")) {
    db.exec('DROP TABLE "background_jobs"');
    dropped.push("background_jobs");
  }
  // 0082: nothing (idempotent inserts).
  // 0081: the two indexes, then the columns (card keys).
  db.exec("DROP INDEX IF EXISTS cards_project_number");
  db.exec("DROP INDEX IF EXISTS projects_card_key");
  for (const [table, column] of [["cards", "number"], ["projects", "card_key"], ["projects", "next_card_number"]] as const) {
    if (hasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN "${column}"`);
      dropped.push(`${table}.${column}`);
    }
  }
  // 0080: agent session search's trigger, its rows in the search index, then its table.
  db.exec("DROP TRIGGER IF EXISTS projects_outside_session_index_ad");
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_entries'").get() !== undefined) {
    db.exec("DELETE FROM search_entries WHERE kind IN ('outside-session', 'outside-turn')");
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outside_session_index'").get() !== undefined) {
    db.exec('DROP TABLE "outside_session_index"');
    dropped.push("outside_session_index");
  }
  // 0079: the table (Settings › Agent account).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_credential'").get() !== undefined) {
    db.exec('DROP TABLE "agent_credential"');
    dropped.push("agent_credential");
  }
  // 0078: nothing (its account row and setting are inserted only where missing on its re-run).
  // 0077: its two tables (the messages first: they reference the links).
  for (const table of ["guest_messages", "guest_links"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined) {
      db.exec(`DROP TABLE ${table}`);
      dropped.push(table);
    }
  }
  // 0076: nothing (its re-run adds its two `cards` columns only where they are missing).
  // 0075: its table.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_api_keys'").get() !== undefined) {
    db.exec("DROP TABLE account_api_keys");
    dropped.push("account_api_keys");
  }
  // 0074: nothing (idempotent inserts).
  // 0073: nothing of its own (two columns of remote tables; they go with those tables below).
  // 0072: a column of `problem_reports`.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'problem_reports'").get() !== undefined && hasColumn(db, "problem_reports", "stale")) {
    db.exec('ALTER TABLE problem_reports DROP COLUMN "stale"');
    dropped.push("problem_reports.stale");
  }
  // 0071: the index, then three columns of `cards`.
  db.exec("DROP INDEX IF EXISTS cards_source_key");
  for (const column of ["source", "source_key", "source_url"]) {
    if (hasColumn(db, "cards", column)) {
      db.exec(`ALTER TABLE cards DROP COLUMN "${column}"`);
      dropped.push(`cards.${column}`);
    }
  }
  // 0070, 0069: their tables (the board's test quarantine and main's test baseline).
  for (const table of ["test_quarantine", "main_test_results"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined) {
      db.exec(`DROP TABLE "${table}"`);
      dropped.push(table);
    }
  }
  // 0068: the table (comments on cards; its index goes with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_comments'").get() !== undefined) {
    db.exec('DROP TABLE "card_comments"');
    dropped.push("card_comments");
  }
  // 0067: the table (Cloud 3, project environments).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_environments'").get() !== undefined) {
    db.exec('DROP TABLE "project_environments"');
    dropped.push("project_environments");
  }
  // 0066: nothing of its own (two `paired_hosts` columns; the table goes with the remote tables below).
  // 0065: three columns of `cards`.
  for (const column of ["priority", "card_type", "bug_proof"]) {
    if (hasColumn(db, "cards", column)) {
      db.exec(`ALTER TABLE cards DROP COLUMN "${column}"`);
      dropped.push(`cards.${column}`);
    }
  }
  // 0064, 0063: their tables (their indexes go with them).
  for (const table of ["problem_reports", "review_findings", "main_red_events"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined) {
      db.exec(`DROP TABLE "${table}"`);
      dropped.push(table);
    }
  }
  // 0062: two columns of `cards`.
  for (const column of ["risk", "risk_raised"]) {
    if (hasColumn(db, "cards", column)) {
      db.exec(`ALTER TABLE cards DROP COLUMN "${column}"`);
      dropped.push(`cards.${column}`);
    }
  }
  // 0061: nothing of its own (an `auth_binding` rebuild; the table goes with the `auth_*` tables below).
  // 0060: the table (its indexes go with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_prechecks'").get() !== undefined) {
    db.exec('DROP TABLE "card_prechecks"');
    dropped.push("card_prechecks");
  }
  // 0059: the table (its index goes with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_reports'").get() !== undefined) {
    db.exec('DROP TABLE "board_reports"');
    dropped.push("board_reports");
  }
  // 0058: the triggers on `cards` first (a downgrade may have re-created them on an older `cards`),
  // then its two tables.
  const metricsTriggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'cards\\_transitions\\_%' ESCAPE '\\'")
    .all() as { name: string }[];
  for (const { name } of metricsTriggers) {
    db.exec(`DROP TRIGGER "${name}"`);
    dropped.push(name);
  }
  for (const table of ["card_metrics", "card_transitions"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined) {
      db.exec(`DROP TABLE "${table}"`);
      dropped.push(table);
    }
  }
  // 0057: the table (its index goes with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get() !== undefined) {
    db.exec('DROP TABLE "notes"');
    dropped.push("notes");
  }
  // 0056: a table (it names `cards`, so it goes before 0055's column).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goal_plans'").get() !== undefined) {
    db.exec('DROP TABLE "goal_plans"');
    dropped.push("goal_plans");
  }
  // 0055: the index first, since SQLite refuses to drop a column an index names.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'cards_parent'").get() !== undefined) {
    db.exec('DROP INDEX "cards_parent"');
    dropped.push("cards_parent");
  }
  if (hasColumn(db, "cards", "parent_id")) {
    db.exec('ALTER TABLE cards DROP COLUMN "parent_id"');
    dropped.push("cards.parent_id");
  }
  // 0047: its triggers first (they sit on the remote tables, which stay until the end).
  for (const trigger of ["push_device_ended", "push_account_ended"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger) === undefined) continue;
    db.exec(`DROP TRIGGER "${trigger}"`);
    dropped.push(trigger);
  }
  // 0052, 0051, 0048 (with 0050's columns) and 0047: tables (their indexes go with them).
  for (const table of ["test_flakes", "project_mcp_servers", "thread_moves", "push_registrations", "push_prefs"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  // 0048: plain columns.
  for (const column of ["move_state", "moved_to", "agent_note"]) {
    if (!hasColumn(db, "threads", column)) continue;
    db.exec(`ALTER TABLE threads DROP COLUMN "${column}"`);
    dropped.push(`threads.${column}`);
  }
  // 0042/0043 and 0041: tables (`device_push_keys` before the remote tables it references).
  for (const table of ["device_push_keys", "mcp_app_views"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  // 0053, 0044 and 0040: plain columns.
  for (const [table, column] of [
    ["cards", "follow_up_of"],
    ["cards", "follow_up_keys"],
    ["cards", "kind"],
    ["card_runs", "reviewed_fingerprint"],
    ["cards", "sandbox_skips"],
    ["cards", "harness_count"],
    ["cards", "harness_reason"],
  ] as const) {
    if (!hasColumn(db, table, column)) continue;
    db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    dropped.push(`${table}.${column}`);
  }
  // 0039 (runs first: they reference the tasks), then 0038: tables (their indexes go with them).
  for (const table of ["scheduled_task_runs", "scheduled_tasks", "scm_undo"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  // 0039: plain columns.
  for (const [table, column] of [
    ["threads", "scheduled_task_id"],
    ["threads", "unattended"],
    ["threads", "max_turns"],
    ["cards", "created_by_label"],
    ["cards", "created_by_task_run"],
  ] as const) {
    if (!hasColumn(db, table, column)) continue;
    db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    dropped.push(`${table}.${column}`);
  }
  // 0035: the table (its index goes with it).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'git_ref_moves'").get() !== undefined) {
    db.exec('DROP TABLE "git_ref_moves"');
    dropped.push("git_ref_moves");
  }
  // 0037: the unique index first, since SQLite refuses to drop a column an index names.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'threads_origin_session'").get() !== undefined) {
    db.exec('DROP INDEX "threads_origin_session"');
    dropped.push("threads_origin_session");
  }
  // 0037, 0036, 0034, 0033, 0032, 0031, 0030, 0029, 0028, 0027, then 0026: plain columns (no index names them).
  for (const [table, column] of [
    ["threads", "origin_session_id"],
    ["threads", "origin"],
    ["messages", "imported"],
    ["cards", "merged_sha"],
    ["cards", "merge_queued_by"],
    ["cards", "merge_queued_at"],
    ["cards", "merge_reason"],
    ["cards", "merge_state"],
    ["card_runs", "stop_requested_at"],
    ["card_runs", "rate_limit_streak"],
    ["card_runs", "resumed_at"],
    ["card_runs", "starter_account_id"],
    ["card_runs", "caller"],
    ["cards", "progress"],
    ["card_runs", "not_before"],
    ["card_runs", "retry_count"],
    ["card_runs", "failure_class"],
    ["cards", "non_owner_author"],
    ["cards", "rule_files_accepted"],
    ["cards", "depends_on"],
    ["card_runs", "approval"],
  ] as const) {
    if (!hasColumn(db, table, column)) continue;
    db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    dropped.push(`${table}.${column}`);
  }
  // 0025: the index first, then the columns (the foreign-key column drops once unindexed).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'threads_parent'").get() !== undefined) {
    db.exec('DROP INDEX "threads_parent"');
    dropped.push("threads_parent");
  }
  for (const column of ["hidden_at", "parent_thread_id"]) {
    if (!hasColumn(db, "threads", column)) continue;
    db.exec(`ALTER TABLE threads DROP COLUMN "${column}"`);
    dropped.push(`threads.${column}`);
  }
  // 0024: the index first, since SQLite refuses to drop a column an index names.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'card_runs_by_thread'").get() !== undefined) {
    db.exec('DROP INDEX "card_runs_by_thread"');
    dropped.push("card_runs_by_thread");
  }
  for (const column of ["review_report", "thread_id"]) {
    if (!hasColumn(db, "card_runs", column)) continue;
    db.exec(`ALTER TABLE card_runs DROP COLUMN "${column}"`);
    dropped.push(`card_runs.${column}`);
  }
  if (hasColumn(db, "threads", "pinned_at")) {
    db.exec('ALTER TABLE threads DROP COLUMN "pinned_at"');
    dropped.push("threads.pinned_at");
  }
  for (const table of ["project_allowed_paths", "queued_messages", "queue_pauses"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  for (const table of ["messages", "card_activity"]) {
    if (!hasColumn(db, table, "actor")) continue;
    db.exec(`ALTER TABLE "${table}" DROP COLUMN "actor"`);
    dropped.push(`${table}.actor`);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_activity'").get() !== undefined) {
    db.exec('DROP TABLE "remote_activity"');
    dropped.push("remote_activity");
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'terminal_opens'").get() !== undefined) {
    db.exec('DROP TABLE "terminal_opens"');
    dropped.push("terminal_opens");
  }
  if (hasColumn(db, "attachments", "account_id")) {
    db.exec('ALTER TABLE attachments DROP COLUMN "account_id"');
    dropped.push("attachments.account_id");
  }
  for (const table of REMOTE_TABLES) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    if (!exists) continue;
    db.exec(`DROP TABLE "${table}"`);
    dropped.push(table);
  }
  const auth = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'")
    .all(AUTH_TABLE_PREFIX) as { name: string }[];
  // Children before `auth_user`, which they reference.
  auth.sort((a, b) => Number(a.name === "auth_user") - Number(b.name === "auth_user"));
  for (const { name } of auth) {
    db.exec(`DROP TABLE "${name}"`);
    dropped.push(name);
  }
  return { dropped };
}
