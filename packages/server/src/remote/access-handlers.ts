import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { AccessRpcs, HOST_DIRECTORY_MAX_ENTRIES, type HostDirectoryEntry, NotFound, type RemoteSelfEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { dbBoundary } from "../handlers/chat.js";
import { currentRemote } from "./caller.js";
import { RemoteAccessRegistry } from "./registry.js";

/*
 * The access group's handlers (remote-access spec, "Access table"): the caller's own account and
 * grants (`open`), the host directory picker a remote `AddProject` browses with (`owner-remote`),
 * and the owner's grant changes (`host-only`).
 */

const GIT_DIR = ".git";
const DIRECTORY_WHAT = "directory";
const REMOTE_CALLER_WHAT = "remote-caller";

/** The directories in `dir` (realpath'd), sorted by name, at most `HOST_DIRECTORY_MAX_ENTRIES`. */
const listDirectories = async (requested: string | undefined) => {
  const base = requested ?? homedir();
  if (!isAbsolute(base)) throw new Error("not absolute");
  const path = await realpath(base);
  const dirents = await readdir(path, { withFileTypes: true });
  const names = dirents.filter((d) => d.isDirectory()).map((d) => d.name).sort((a, b) => a.localeCompare(b));
  const entries: HostDirectoryEntry[] = [];
  for (const name of names.slice(0, HOST_DIRECTORY_MAX_ENTRIES)) {
    const child = join(path, name);
    const git = await lstat(join(child, GIT_DIR)).then(
      () => true,
      () => false,
    );
    entries.push({ name, path: child, git });
  }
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
            const changes = registry.changes(remote.accountId).pipe(
              Stream.map((c): RemoteSelfEvent => ({ type: "access-changed", granted: c.granted, removed: c.removed })),
            );
            const grants = yield* registry.grants(remote.accountId, remote.isOwner);
            const self: RemoteSelfEvent = { type: "self", accountId: remote.accountId, name: remote.name, isOwner: remote.isOwner, grants: [...grants].sort() };
            return Stream.concat(Stream.succeed(self), changes);
          }),
        ),
      ListHostDirectory: ({ path }) =>
        Effect.tryPromise({
          try: () => listDirectories(path),
          catch: () => new NotFound({ what: DIRECTORY_WHAT, id: path ?? "" }),
        }),
      SetGrants: ({ accountId, projectIds }) => registry.setGrants(accountId, projectIds).pipe(dbBoundary("SetGrants")),
    };
  }),
);
