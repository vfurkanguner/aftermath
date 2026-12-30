import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * The status bar's Ports (2026-12-15): the TCP ports listening on this Mac, each with the process
 * that holds it and the workspace folder (a project or one of its worktrees) its working directory
 * is in. Browser-safe: Schema and RPC definitions only. The owner's: the ports are the host's, and a
 * row opens `http://localhost:<port>` on the Mac whose window shows it.
 *
 * The server reads them with `lsof` on each ask (no watcher of its own); the window asks only while
 * it is visible, every `PORTS_POLL_MS`, and every `PORTS_POLL_OPEN_MS` while the popover is open.
 * Nothing here ever signals or touches a process.
 */

/** How often the status bar asks while the window is visible and the popover is closed (ms). */
export const PORTS_POLL_MS = 30_000;
/** How often the popover asks while it is open (ms). */
export const PORTS_POLL_OPEN_MS = 5_000;

/** The workspace folder a port's process works in: a project's root, or one of its active worktrees. */
export const PortWorkspace = Schema.Struct({
  /** `project:<id>` or `worktree:<id>`: one group per key. */
  key: Schema.String,
  projectId: Schema.String,
  worktreeId: Schema.NullOr(Schema.String),
  /** The project's name, or the worktree's card or chat title (its branch when it has neither). */
  label: Schema.String,
  /** The folder's absolute path. */
  root: Schema.String,
});
export type PortWorkspace = typeof PortWorkspace.Type;

/** One listening socket: a process may listen on the same port at several addresses (IPv4 and IPv6). */
export const ListeningPort = Schema.Struct({
  port: Schema.Int,
  /** As lsof prints it: `127.0.0.1:3000`, `[::1]:4799`, `*:8080`. */
  address: Schema.String,
  pid: Schema.Int,
  /** The process's command name (`node`, `figma_agent`). */
  process: Schema.String,
  /** The process's working directory, when it could be read. */
  cwd: Schema.NullOr(Schema.String),
  /** `null`: external (outside every project and worktree). */
  workspace: Schema.NullOr(PortWorkspace),
});
export type ListeningPort = typeof ListeningPort.Type;

export const PortsList = Schema.Struct({
  /** Sorted by port, then address. */
  ports: Schema.Array(ListeningPort),
});
export type PortsList = typeof PortsList.Type;

export const PortRpcs = RpcGroup.make(
  /** `threadId`: only those of the folder that thread works in, on the machine it works on. */
  Rpc.make("ListPorts", { payload: { threadId: Schema.optionalKey(Schema.String) }, success: PortsList, error: Schema.Union([NotFound, DbError]) }),
  /**
   * Finder shows the folder the process listening on `port` works in. The server reads it again
   * (the client's path is never used): `NotFound` when that process no longer listens there.
   */
  Rpc.make("RevealPortFolder", {
    payload: { pid: Schema.Int, port: Schema.Int },
    error: Schema.Union([NotFound, DbError]),
  }),
);
