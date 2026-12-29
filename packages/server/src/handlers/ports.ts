import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { NotFound, PortRpcs, type PortWorkspace } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { toPorts, type WorkspaceRoot } from "../ports/lsof.js";
import { isReservedLocalPort } from "../ports/local-connect.js";
import { makePortsReader } from "../ports/ports-service.js";
import { workdirFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

/*
 * The status bar's Ports (2026-12-15), host-only. `ListPorts` reads this Mac's listening TCP ports
 * (`ports/ports-service.ts`) and puts each in the project or active worktree whose folder holds its
 * process's working directory; the rest are external. `RevealPortFolder` shows that working
 * directory in Finder, read again from lsof for the asked pid and port. No process is ever touched.
 */

export interface PortsOptions {
  /** TEST ONLY: Reveal records its `open` arguments here instead of starting `open`. */
  readonly onOpen?: (args: ReadonlyArray<string>) => void;
}

const openOnHost = (args: ReadonlyArray<string>) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", [...args], { stdio: "ignore", detached: true });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`open exited ${code}`))));
  });

/** A folder's path, plus its real path when that differs (lsof prints the real one: `/private/var/...`). */
const pathsOf = async (path: string): Promise<string[]> => {
  const real = await realpath(path).catch(() => path);
  return real === path ? [path] : [path, real];
};

export const makePortsHandlers = (opts: PortsOptions = {}) =>
  PortRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const withSql = Effect.provideService(SqlClient.SqlClient, sql);
      const read = makePortsReader();

      /** Every project's root and every active worktree, labelled as the editor's picker labels them. */
      const roots = Effect.gen(function* () {
        const out: WorkspaceRoot[] = [];
        for (const project of yield* Projects.list().pipe(withSql)) {
          const workspace: PortWorkspace = { key: `project:${project.id}`, projectId: project.id, worktreeId: null, label: project.name, root: project.path };
          out.push({ workspace, paths: yield* Effect.promise(() => pathsOf(project.path)) });
          for (const w of yield* Worktrees.listByProject(project.id).pipe(withSql)) {
            if (w.state !== "active") continue;
            let label = w.branch;
            if (w.cardId !== null) {
              const card = yield* Cards.get(w.cardId).pipe(withSql);
              if (Option.isSome(card)) label = card.value.title;
            } else if (w.threadId !== null) {
              const thread = yield* Threads.get(w.threadId).pipe(withSql);
              if (Option.isSome(thread)) label = thread.value.title;
            }
            const wt: PortWorkspace = { key: `worktree:${w.id}`, projectId: project.id, worktreeId: w.id, label, root: w.path };
            out.push({ workspace: wt, paths: yield* Effect.promise(() => pathsOf(w.path)) });
          }
        }
        return out;
      });

      const folderOf = (threadId: string) =>
        Effect.gen(function* () {
          const thread = yield* Threads.get(threadId);
          if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
          return yield* workdirFor(thread.value.projectId, threadId);
        }).pipe(withSql);

      return PortRpcs.of({
        ListPorts: ({ threadId }) =>
          Effect.gen(function* () {
            const folder = threadId === undefined ? null : yield* folderOf(threadId);
            const snapshot = yield* Effect.promise(() => read());
            if (folder !== null) {
              const of: PortWorkspace = { key: `thread:${threadId}`, projectId: folder.projectId, worktreeId: null, label: "", root: folder.path };
              const paths = yield* Effect.promise(() => pathsOf(folder.path));
              return { ports: toPorts(snapshot.listens, snapshot.cwds, [{ workspace: of, paths }]).filter((l) => l.workspace !== null && !isReservedLocalPort(l.port)) };
            }
            return { ports: toPorts(snapshot.listens, snapshot.cwds, yield* roots) };
          }).pipe(dbBoundary("ListPorts")),

        RevealPortFolder: ({ pid, port }) =>
          Effect.gen(function* () {
            // A fresh read: the process may have stopped (and its pid been reused) since the list.
            const snapshot = yield* Effect.promise(() => read(true));
            const listens = snapshot.listens.some((l) => l.pid === pid && l.port === port);
            const cwd = snapshot.cwds.get(pid);
            if (!listens || cwd === undefined) return yield* Effect.fail(new NotFound({ what: "port", id: String(port) }));
            const args = ["-R", cwd];
            if (opts.onOpen !== undefined) return opts.onOpen(args);
            yield* Effect.tryPromise(() => openOnHost(args)).pipe(Effect.orDie);
          }).pipe(dbBoundary("RevealPortFolder")),
      });
    }),
  );
