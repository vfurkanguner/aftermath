import { call } from "@/data/connection";

/*
 * The files the "Open" page's search matches: every file of the chat's checkout (its worktree,
 * else the project root), as quick open lists them. Read once per chat while the page is used and
 * kept for a short while, so typing does not ask the server on every key.
 */

/** How long a chat's list is reused before it is read again. */
const FRESH_MS = 30_000;

export type ProjectFiles = { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false };

const cache = new Map<string, { readonly at: number; readonly files: Promise<ProjectFiles> }>();

const read = async (projectId: string, threadId: string | null): Promise<ProjectFiles> => {
  const targets = await call((c) => c.EditorTargets({ projectId, ...(threadId === null ? {} : { threadId }) }));
  if (!targets.ok) return { ok: false };
  const listed = await call((c) => c.EditorListFiles({ projectId, target: targets.value.current }));
  return listed.ok ? { ok: true, paths: listed.value.paths } : { ok: false };
};

export const projectFiles = (chatKey: string, projectId: string, threadId: string | null): Promise<ProjectFiles> => {
  const hit = cache.get(chatKey);
  if (hit !== undefined && Date.now() - hit.at < FRESH_MS) return hit.files;
  const files = read(projectId, threadId);
  cache.set(chatKey, { at: Date.now(), files });
  // A failed read is not kept: the next keystroke tries again.
  void files.then((r) => {
    if (!r.ok && cache.get(chatKey)?.files === files) cache.delete(chatKey);
  });
  return files;
};
