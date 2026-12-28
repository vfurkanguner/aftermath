import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { AccessRpcs, CloneFailed, HOST_DIRECTORY_MAX_ENTRIES, type HostDirectoryEntry, NotFound, type RemoteSelfEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { dbBoundary } from "../handlers/chat.js";
import { currentRemote } from "./caller.js";
import { cloneRepo } from "./clone-repo.js";
import { findRepos } from "./find-repos.js";
import { listGithubRepos } from "./github-repos.js";
import { RemoteAccessRegistry } from "./registry.js";

/*
 * The access group's handlers (remote-access spec, "Access table"): the caller's own account and
 * grants (`open`), the host directory picker a remote `AddProject` browses with (`owner-remote`),
 * and the owner's grant changes (`host-only`).
 */

const GIT_DIR = ".git";
/** `.git` probes in flight at once while listing a directory. */
const GIT_PROBE_CONCURRENCY = 16;
const DIRECTORY_WHAT = "directory";
const REMOTE_CALLER_WHAT = "remote-caller";

/** The directories in `dir` (realpath'd), sorted by name, at most `HOST_DIRECTORY_MAX_ENTRIES`. */
const listDirectories = async (requested: string | undefined) => {
  const base = requested ?? homedir();
  if (!isAbsolute(base)) throw new Error("not absolute");
  const path = await realpath(base);
  const dirents = await readdir(path, { withFileTypes: true });
  const names = dirents.filter((d) => d.isDirectory()).map((d) => d.name).sort((a, b) => a.localeCompare(b));
  const kept = names.slice(0, HOST_DIRECTORY_MAX_ENTRIES);
  const entries: HostDirectoryEntry[] = new Array(kept.length);
  // A few `.git` probes at a time: a large home directory never opens thousands of calls at once.
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < kept.length; i = next++) {
      const name = kept[i]!;
      const child = join(path, name);
      const git = await lstat(join(child, GIT_DIR)).then(
        () => true,
        () => false,
      );
      entries[i] = { name, path: child, git };
    }
  };
  await Promise.all(Array.from({ length: Math.min(GIT_PROBE_CONCURRENCY, kept.length) }, worker));
  const parent = dirname(path);
  return { path, parent: parent === path ? null : parent, entries, truncated: names.length > HOST_DIRECTORY_MAX_ENTRIES };
};

export const accessHandlersLayer = AccessRpcs.toLayer(
  Effect.gen(function* () {
    const registry = yield* RemoteAccessRegistry;
    return {
      WatchRemoteSelf: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const remote = yield* currentRemote;
            if (remote === undefined) return Stream.fail(new NotFound({ what: REMOTE_CALLER_WHAT, id: "" }));
            // Subscribed before the grants are read: a change in between is never lost.
            return registry.grantsThenChanges(remote.accountId, remote.isOwner).pipe(
              Stream.map(
                (e): RemoteSelfEvent =>
                  e._tag === "initial"
                    ? { type: "self", accountId: remote.accountId, name: remote.name, isOwner: remote.isOwner, grants: [...e.grants].sort() }
                    : { type: "access-changed", granted: e.change.granted, removed: e.change.removed },
              ),
            );
          }),
        ),
      ListHostDirectory: ({ path }) =>
        Effect.tryPromise({
          try: () => listDirectories(path),
          catch: () => new NotFound({ what: DIRECTORY_WHAT, id: path ?? "" }),
        }),
      // Unreadable folders are left out, so it never fails: at worst an empty list.
      FindRepos: ({ near }) => Effect.promise(() => findRepos({ near: near ?? [] }).catch(() => [])),
      CloneRepo: ({ repo }) =>
        Effect.tryPromise({
          try: () => cloneRepo(repo),
          catch: (error) => (error instanceof CloneFailed ? error : new CloneFailed({ reason: "failed" })),
        }),
      ListGithubRepos: () => listGithubRepos,
      SetGrants: ({ accountId, projectIds, permissions }) =>
        registry.setGrants(accountId, projectIds, permissions).pipe(
          Effect.map(({ granted, removed }) => ({ granted, removed })),
          dbBoundary("SetGrants"),
        ),
    };
  }),
);
