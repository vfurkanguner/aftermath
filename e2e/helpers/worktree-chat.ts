import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { projectWorktreesKey, worktreesHomeFor } from "../../packages/server/src/git/worktree-location";
import { git, makeBoardRepo } from "./board";
import { rpcDetailed } from "./phase9";
import { p10Diag } from "./phase10";

/*
 * T12's worktree chats (spec §11.8, R19–R21): scratch repos of each refused shape, the chat's
 * worktree row read from the DB, the create RPC, and the `worktreeChat` counters. Every git call
 * goes through board.ts's `git()`, whose env is a scratch home (HOME, XDG_CONFIG_HOME,
 * GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM=1): never the runner's own config.
 */

export { downgradeTo0011 } from "./phase10";

const DB_FILE = "aftermath.db";
export const CHAT_SLUG_PREFIX = "chat-";
export const EXCLUDE_LINE = "/.aftermath/";
/** Where worktrees lived before AFT-584 (inside the project): the app makes nothing new there. */
export const WORKTREES_DIR = ".aftermath/worktrees";
/**
 * AFT-584: where the app under test makes a project's worktree for `slug`:
 * `<dataDir>-worktrees/<project key>/<slug>`, the server's own mapping (`git/worktree-location.ts`).
 */
export const worktreePathFor = (dataDir: string, root: string, slug: string): string => {
  const home = worktreesHomeFor(dataDir);
  const realHome = existsSync(home) ? realpathSync(home) : join(realpathSync(dirname(home)), basename(home));
  return join(realHome, projectWorktreesKey(realpathSync(root)), slug);
};
/** AFT-584: the folder holding every worktree of the project at `root`. */
export const worktreesDirFor = (dataDir: string, root: string): string => dirname(worktreePathFor(dataDir, root, "x"));
export const BRANCH_PREFIX = "aftermath/";
/** §11.8's toast copy by `WorktreeError` reason (`data/store.ts`). */
export const WORKTREE_ERROR_COPY = {
  "unsafe-repo": "This project's .git is not in a shape the app can trust",
  "not-git": "Not a git repository",
  "no-commits": "The repository has no commits yet",
} as const;
export const WORKTREE_MISSING_MESSAGE = "Worktree folder is missing";
export const NOT_GIT_REASON = "Not a git repository";
/** Budgets (Global Constraints table, T12 rows). */
export const WORKTREE_CHAT_FIRST_TURN_MS = 2_000;
/** H */
export const ROOT_CHAT_WORKTREE_CALLS = 0;
export const ROOT_CHATS = 10;
export const LARGE_REPO_FILES = 2_000;

/** The slug `chat-<slugify(title)>` (kanban/slug.ts's rule, for the ASCII titles the tests use). */
export const chatSlug = (title: string): string =>
  `${CHAT_SLUG_PREFIX}${title.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`.slice(0, 40).replace(/^-+|-+$/g, "");

export type WorktreeRow = { id: string; projectId: string; cardId: string | null; threadId: string | null; path: string; branch: string; state: string; origin: string; baseDirty: number };

/** Every worktree row, read-only (WAL lets the app keep running). */
export function worktreeRows(dataDir: string): WorktreeRow[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const hasOrigin = (db.prepare("SELECT name FROM pragma_table_info('worktrees')").all() as { name: string }[]).some((r) => r.name === "origin");
    return db
      .prepare(
        `SELECT id, project_id AS projectId, card_id AS cardId, thread_id AS threadId, path, branch, state, ${hasOrigin ? "origin" : "'card'"} AS origin, base_dirty AS baseDirty FROM worktrees`,
      )
      .all() as WorktreeRow[];
  } finally {
    db.close();
  }
}

export const worktreeOfThread = (dataDir: string, threadId: string): WorktreeRow | undefined => worktreeRows(dataDir).find((w) => w.threadId === threadId);

/** The thread ids titled `title`, read-only. */
export function threadIdsTitled(dataDir: string, title: string): string[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return (db.prepare("SELECT id FROM threads WHERE title = ? ORDER BY created_at").all(title) as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

/** `CreateThread { worktree: true }` from the test page (the toggle forced on through the RPC). */
export async function createWorktreeChatRpc(
  page: Page,
  projectId: string,
  title: string,
  opts: { accountId?: string; permissionMode?: "auto" | "ask" } = {},
): Promise<{ ok: true; id: string } | { ok: false; tag: string; reason: string | null }> {
  const exit = await rpcDetailed(page, "CreateThread", {
    projectId,
    agent: "claude",
    model: "haiku",
    permissionMode: opts.permissionMode ?? "auto",
    title,
    worktree: true,
    ...(opts.accountId === undefined ? {} : { accountId: opts.accountId }),
  });
  if (exit.ok) return { ok: true, id: (exit.value as { id: string }).id };
  return { ok: false, tag: exit.tag, reason: typeof exit.error?.reason === "string" ? exit.error.reason : null };
}

export type WorktreeChatDiag = {
  creates: number;
  rollbacks: number;
  createMs: { count: number; p50Ms: number; p95Ms: number; maxMs: number };
  /** git invocations of the worktree engine (`git/worktree.ts`) since start (T12, f4c859a). */
  engineGitCalls: number;
};

export async function worktreeChatDiag(page: Page): Promise<WorktreeChatDiag> {
  const d = (await p10Diag(page)) as unknown as { worktreeChat?: Partial<WorktreeChatDiag> };
  if (d.worktreeChat === undefined) throw new Error("GetDiagnostics has no worktreeChat field (T12)");
  if (typeof d.worktreeChat.engineGitCalls !== "number") throw new Error("GetDiagnostics has no worktreeChat.engineGitCalls (T12 f4c859a)");
  return d.worktreeChat as WorktreeChatDiag;
}

/** A repo whose project folder holds a `.git` FILE (a linked worktree of another scratch repo). */
export function makeGitFileProject(): { path: string; cleanup: () => void } {
  const main = makeBoardRepo();
  const parent = mkdtempSync(join(tmpdir(), "aftermath-gitfile-"));
  const path = join(parent, "linked");
  git(main, "worktree", "add", "-q", "-b", "linked-side", path);
  return { path, cleanup: () => (rmSync(join(main, ".."), { recursive: true, force: true }), rmSync(parent, { recursive: true, force: true })) };
}

/** A plain folder (no `.git` at all). */
export function makeNotGitDir(): { path: string; cleanup: () => void } {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-notgit-"));
  const path = join(parent, "plain");
  mkdirSync(path);
  writeFileSync(join(path, "README.md"), "# not a repo\n");
  return { path, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

/** A repo of `files` committed files across nested dirs (the perf test's 2 000-file repo). */
export function makeLargeRepo(files = LARGE_REPO_FILES): string {
  const repo = makeBoardRepo();
  for (let i = 0; i < files; i++) {
    const dir = join(repo, "src", `area-${String(Math.floor(i / 100)).padStart(2, "0")}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `file-${String(i).padStart(4, "0")}.ts`), `export const v${i} = ${i};\n`);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "many files");
  return repo;
}

/** Inserts a project row for a folder AddProject would refuse (the app must be closed). */
export function insertProjectRow(dataDir: string, path: string, name: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    const id = randomUUID();
    db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)").run(id, name, realpathSync(path), new Date().toISOString());
    return id;
  } finally {
    db.close();
  }
}

/** A hand-inserted chat row left `creating` (a quit mid-create); the app must be closed. */
export function insertCreatingChatRow(dataDir: string, projectId: string, path: string, branch: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
       VALUES (?, ?, NULL, NULL, ?, ?, 'main', '0000000000000000000000000000000000000000', 0, 'creating', ?, NULL, 'chat')`,
    ).run(id, projectId, path, branch, new Date().toISOString());
    return id;
  } finally {
    db.close();
  }
}

/** How many lines of `<repo>/.git/info/exclude` equal `EXCLUDE_LINE`. */
export function excludeLines(repo: string): number {
  const file = join(repo, ".git", "info", "exclude");
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() === EXCLUDE_LINE).length;
}

/** `git status --porcelain` of a repo (the scratch git env). */
export const porcelain = (repo: string): string => git(repo, "status", "--porcelain");
