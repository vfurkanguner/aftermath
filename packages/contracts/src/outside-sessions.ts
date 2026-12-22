import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";
import { NonNegativeInt, ThreadEvent } from "./events.js";

/*
 * Agent import (spec 2026-12-06-agent-import-design.md): Claude Code sessions started outside
 * Aftermath, listed per project ("From terminal"), previewed read-only, and continued in an
 * Aftermath chat. Transcripts are read only through the SDK's session functions; nothing here
 * carries a path.
 */

/** A session written within this many ms counts as live: importing it forks it instead. */
export const OUTSIDE_SESSION_LIVE_MS = 2 * 60 * 1000;

/** The most sessions one project lists (newest first). */
export const OUTSIDE_SESSIONS_MAX = 50;

/** Which agent's own history a session comes from (absent: Claude Code, the "From terminal" list). */
export const OUTSIDE_SOURCES = ["claude-code", "codex"] as const;
export type OutsideSource = (typeof OUTSIDE_SOURCES)[number];

export const OutsideSession = Schema.Struct({
  sessionId: Schema.String,
  /** Absent: a Claude Code session. `codex`: a Codex thread (opened from agent session search). */
  source: Schema.optionalKey(Schema.Literals(OUTSIDE_SOURCES)),
  /** The Aftermath account whose config dir holds the transcript. */
  accountId: Schema.String,
  /** The session's custom title, else its summary or first prompt; secrets masked. */
  title: Schema.String,
  /** The git branch at the session's end; null when the transcript does not say. */
  branch: Schema.NullOr(Schema.String),
  /** Epoch ms of the transcript's last write. */
  lastModified: NonNegativeInt,
  /** Written within `OUTSIDE_SESSION_LIVE_MS`: Continue forks it. */
  live: Schema.Boolean,
  /**
   * Where the session ran when that is not the project's root (another git worktree of the repo,
   * e.g. `../repo-feat`), relative to the root; null when it ran in the root. Such a session is
   * listed but cannot be continued here: its chat would run in the wrong folder, and the SDK finds
   * a session to resume by its cwd.
   */
  elsewhere: Schema.NullOr(Schema.String),
});
export type OutsideSession = typeof OutsideSession.Type;

/** The UI's copy for a session that ran in another worktree (`elsewhere`). */
export const elsewhereCopy = (where: string): string =>
  `Started in another worktree (${where}); open that folder as a project to continue.`;

export const OutsideSessionPreview = Schema.Struct({
  /** The history as the chat would show it (synthetic thread id `preview`); secrets masked. */
  events: Schema.Array(ThreadEvent),
  /** How many secrets were masked. */
  masked: NonNegativeInt,
  /** More messages exist than the preview read. */
  truncated: Schema.Boolean,
  live: Schema.Boolean,
});
export type OutsideSessionPreview = typeof OutsideSessionPreview.Type;

/** The SDK reader failed or timed out (the transcript store could not be read). */
export class OutsideSessionsUnavailable extends Schema.TaggedError<OutsideSessionsUnavailable>()(
  "OutsideSessionsUnavailable",
  { message: Schema.String },
) {}

/**
 * The session cannot be continued here. `elsewhere`: it ran in another worktree (`where`).
 * `taken`: a chat already holds it (as its session or as the session it came from); `threadId` is
 * that chat when it is in this project on this account (open it), else null.
 */
export class OutsideSessionRefused extends Schema.TaggedError<OutsideSessionRefused>()("OutsideSessionRefused", {
  /** `live`: a Codex thread still being written; it is continued once it is idle (no fork is made). */
  reason: Schema.Literals(["elsewhere", "taken", "live"]),
  where: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
}) {}

const SessionRef = {
  projectId: Schema.String,
  accountId: Schema.String,
  sessionId: Schema.String,
  /** Absent: Claude Code. `codex`: a Codex thread, read through Codex's own app-server. */
  source: Schema.optionalKey(Schema.Literals(OUTSIDE_SOURCES)),
};

/** The UI's copy for a Codex thread that is still being written (`live`). */
export const CODEX_LIVE_COPY = "Still active in Codex: continue it here once it has been idle for two minutes.";

export const OutsideSessionRpcs = RpcGroup.make(
  /** The project's outside sessions over every live Claude account, newest first. */
  Rpc.make("ListOutsideSessions", {
    payload: { projectId: Schema.String, fresh: Schema.optional(Schema.Boolean) },
    success: Schema.Array(OutsideSession),
    error: Schema.Union([NotFound, OutsideSessionsUnavailable, DbError]),
  }),
  Rpc.make("PreviewOutsideSession", {
    payload: SessionRef,
    success: OutsideSessionPreview,
    error: Schema.Union([NotFound, OutsideSessionRefused, OutsideSessionsUnavailable, DbError]),
  }),
  /**
   * Makes an Aftermath chat holding the session's history (masked) that resumes it on the next
   * message: in place when idle, a fork when live (`forked: true`). A session a chat of this project
   * and account already holds returns that chat; one held elsewhere, or run in another worktree, is
   * `OutsideSessionRefused`.
   */
  Rpc.make("ImportOutsideSession", {
    payload: SessionRef,
    success: Schema.Struct({ threadId: Schema.String, forked: Schema.Boolean }),
    error: Schema.Union([NotFound, OutsideSessionRefused, OutsideSessionsUnavailable, DbError]),
  }),
);
