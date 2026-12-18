import { stat } from "node:fs/promises";
import { DOC_LINKED_CARDS_MAX, type DocInfo } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { gitBaseEnv } from "../git/env.js";
import { runRemoteGit } from "../git/remote.js";

/*
 * Docs (UI v3 P8c): "Edited by … · 2 h ago · Linked to N cards" under a page's title. Who edited
 * it last comes from git (the file's last commit, or its own time while it has changes not
 * committed yet); the linked cards are the project's cards whose title or description names the
 * page's path. Nothing is stored.
 */

const local = { mode: "local", readOnly: true } as const;

/** `%an\0%at` of the last commit touching `rel` as `{ name, at }` (ms), or null when there is none. */
export const parseLastCommit = (out: string): { readonly name: string; readonly at: number } | null => {
  const line = out.trim();
  if (line === "") return null;
  const [name = "", at = ""] = line.split("\0");
  const seconds = Number(at);
  if (name.trim() === "" || !Number.isFinite(seconds) || seconds <= 0) return null;
  return { name: name.trim().slice(0, 200), at: seconds * 1000 };
};

/**
 * Who last edited `rel` in the checkout at `root` (`abs`: the same file, for its time). `git`:
 * whether git may be asked about this checkout at all; a failing git reads as "unknown" (null).
 */
export const editedBy = (root: string, rel: string, abs: string, git: boolean): Effect.Effect<DocInfo["editedBy"]> =>
  Effect.gen(function* () {
    if (!git) return null;
    // A file name is a literal path, never a glob or a `:(magic)` pathspec.
    const env = { ...gitBaseEnv(), GIT_LITERAL_PATHSPECS: "1" };
    const status = yield* runRemoteGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", rel], env, local).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    if (status.replace(/\0/g, "").trim() !== "") {
      const mtime = yield* Effect.promise(() => stat(abs).then((s) => s.mtimeMs, () => null));
      if (mtime !== null) return { name: null, at: Math.round(mtime), uncommitted: true };
    }
    const log = yield* runRemoteGit(root, ["log", "-1", "--format=%an%x00%at", "--", rel], env, local).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    const last = parseLastCommit(log);
    return last === null ? null : { ...last, uncommitted: false };
  });

/** The project's cards (newest first, at most `DOC_LINKED_CARDS_MAX`) whose title or description names `rel`. */
export const linkedCards = (projectId: string, rel: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; key: string; title: string; column: string }>`
      SELECT c.id AS id, COALESCE(p.card_key, 'CARD') || '-' || COALESCE(c.number, 0) AS key, c.title AS title, c.column_id AS "column"
      FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.project_id = ${projectId} AND (instr(c.title, ${rel}) > 0 OR instr(c.description, ${rel}) > 0)
      ORDER BY c.updated_at DESC, c.id LIMIT ${DOC_LINKED_CARDS_MAX}`;
    return rows.map((r) => ({ cardId: String(r.id), key: String(r.key), title: String(r.title), column: String(r.column) }));
  }).pipe(Effect.orDie);
