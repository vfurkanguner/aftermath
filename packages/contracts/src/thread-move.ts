import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";
import { BOARD_COLUMNS } from "./board.js";
import { AgentId, EffortLevel, MovePeer, PermissionMode, SANDBOX_MODES, Thread, THREAD_ORIGINS, ThreadWaiting } from "./domain.js";
import { ARTIFACT_MAX_FILES, Artifact, ArtifactVersion } from "./artifacts.js";
import { DbError, NotFound } from "./errors.js";
import { ApprovalAnswer, ApprovalRequest } from "./events.js";
import { AttachmentRejected, MAX_ATTACHMENTS_PER_MESSAGE } from "./media.js";

/*
 * Thread move (spec 2026-12-07-thread-move-design.md): an idle thread (with its sub-chats, its card,
 * its worktree's branch and uncommitted files, and its Claude session) handed to another of the
 * owner's machines. The bundle is a manifest plus parts; the target trusts none of it: the manifest
 * is decoded with these schemas and every part name and session path is checked here.
 */

/** Paths of the LAN app's move routes (signed, owner devices only). */
export const THREAD_MOVE_OUT_PATH = "/thread-move/out";
export const THREAD_PORT_PATH = "/thread-move/port";
/** That path's upgrade: HTTP/2 whose `CONNECT`s each reach one port of the host's localhost. */
export const THREAD_PORT_PROTOCOL = "aftermath-port";
export const THREAD_MOVE_IN_PATH = "/thread-move/in";
/** AFT-644: `GET ?agent=claude&account=<name>` (no `account`: the default) → `{ signedIn }`, asked before a push claims the thread. */
export const THREAD_MOVE_READY_PATH = "/thread-move/ready";
/** `POST {rootCommits, originUrl, name}` → `{known, make, tips}`: what the target has of the project. */
export const THREAD_MOVE_PROJECT_PATH = "/thread-move/project";
/**
 * AFT-645: the agent's own sign-in on a paired server, started from this Mac (owner devices only):
 * `POST {agent}` starts it, `GET /<id>` reads it, `POST /<id>/code {code}` hands it a pasted code.
 * Every answer is an `RemoteSignIn`. The credentials stay there, in the remote user's config.
 */
export const AGENT_SIGN_IN_PATH = "/thread-move/sign-in";
/** A cloud host's GitHub sign-in: GET how it is, POST this Mac's, DELETE. */
export const HOST_GITHUB_PATH = "/thread-move/github";

/** A part's name: the git bundle, an attachment (by content hash), a session file, a thread's messages. */
export const MOVE_PART_NAME = /^(?:repo\.bundle|att-[0-9a-f]{64}|session-[0-9]{1,6}|messages-[0-9]{1,4})$/;
export const isMovePartName = (name: string): boolean => MOVE_PART_NAME.test(name);

/** One segment of a session file's relative path. */
const SESSION_SEGMENT = /^[A-Za-z0-9_.-]{1,128}$/;
/** Session ids are UUIDs: anything else is never joined into a path. */
export const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_DEPTH_MAX = 8;

/**
 * The Claude CLI's transcript extension, named here only: the server's session copy (`chat/
 * session-move.ts`) and thread move (`chat/session-bundle.ts`) reach it through the two helpers
 * below. Neither reads usage from a transcript (phase-5b's bundle scan allows this one line).
 */
const TRANSCRIPT_EXT = ".jsonl";
/** A session's own transcript file name. */
export const transcriptFileName = (sessionId: string): string => `${sessionId}${TRANSCRIPT_EXT}`;
/** Whether a session file (a relative path) is a transcript, not a tool result. */
export const isTranscriptFile = (rel: string): boolean => rel.endsWith(TRANSCRIPT_EXT);

/**
 * A session file's path relative to the encoded-cwd folder: the `<sid>` transcript or `<sid>/…`
 * (subagent transcripts). Relative, no `.`/`..`, safe segments, at most `SESSION_DEPTH_MAX` deep.
 */
export const isSessionRel = (rel: string, sessionId: string): boolean => {
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  const segments = rel.split("/");
  if (segments.length > SESSION_DEPTH_MAX) return false;
  if (segments.some((s) => !SESSION_SEGMENT.test(s) || s === "." || s === "..")) return false;
  if (segments.length === 1) return rel === transcriptFileName(sessionId);
  return segments[0] === sessionId;
};

/** A UUID (move ids, and every id the routes take). */
export const MOVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GitSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const PartName = Schema.String.check(Schema.isPattern(MOVE_PART_NAME));
const Size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const MoveThreadEntry = Schema.Struct({
  /** The source's id: the target makes a new one. */
  id: Schema.String,
  title: Schema.String,
  agent: AgentId,
  model: Schema.String,
  /** AFT-642: the thread's picked effort; absent: the model's default (and from an older source). */
  effort: Schema.optionalKey(Schema.String),
  permissionMode: PermissionMode,
  sandbox: Schema.Literals(SANDBOX_MODES),
  alwaysAllowedTools: Schema.Array(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  /** The source account's name; null with `accountIsDefault` for the default account. */
  accountName: Schema.NullOr(Schema.String),
  accountIsDefault: Schema.Boolean,
  /** The source id of the root this sub-chat hangs under (one of the bundle's threads), else null. */
  parentId: Schema.NullOr(Schema.String),
  hidden: Schema.Boolean,
  pinned: Schema.Boolean,
  /** Shared with the project on the source; absent (an older source too): it arrives unshared. */
  shared: Schema.optionalKey(Schema.Boolean),
  origin: Schema.NullOr(Schema.Literals(THREAD_ORIGINS)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** The part holding its messages, one JSON object per line. */
  messagesPart: PartName,
  messageCount: Size,
});
export type MoveThreadEntry = typeof MoveThreadEntry.Type;

/** One line of a `messages-<n>` part. `body` and `actor` are the stored JSON text, decoded on import. */
export const MoveMessageLine = Schema.Struct({
  seq: Size,
  turnId: Schema.String,
  type: Schema.String,
  body: Schema.String,
  at: Schema.String,
  actor: Schema.NullOr(Schema.String),
});
export type MoveMessageLine = typeof MoveMessageLine.Type;

export const MoveCardEntry = Schema.Struct({
  id: Schema.String,
  column: Schema.Literals(BOARD_COLUMNS),
  title: Schema.String,
  description: Schema.String,
  agent: AgentId,
  model: Schema.String,
  permissionMode: PermissionMode,
  progress: Schema.NullOr(Schema.String),
  accountName: Schema.NullOr(Schema.String),
  accountIsDefault: Schema.Boolean,
  activity: Schema.Array(Schema.Struct({ at: Schema.String, text: Schema.String, actor: Schema.NullOr(Schema.String) })),
  runs: Schema.Array(Schema.Struct({ kind: Schema.String, state: Schema.String, endedAt: Schema.NullOr(Schema.String) })),
  dependsOnTitles: Schema.Array(Schema.String),
});
export type MoveCardEntry = typeof MoveCardEntry.Type;

export const MoveGit = Schema.Struct({
  slug: Schema.String,
  baseSha: GitSha,
  tipSha: GitSha,
  wipSha: Schema.NullOr(GitSha),
  /** `repo.bundle`, or null when there is nothing past the base (no commit, no WIP). */
  bundlePart: Schema.NullOr(Schema.Literal("repo.bundle")),
  /** The worktree's origin on the source: a card's or a worktree chat's. */
  origin: Schema.Literals(["card", "chat"]),
  baseDirty: Schema.Boolean,
});
export type MoveGit = typeof MoveGit.Type;

/** The longest message a move carries, and how many. */
const START_TEXT_MAX = 1_000_000;
const START_MESSAGES_MAX = 200;
/** What the thread is sent once it has arrived, oldest first: a first message, or its queue. */
export const MoveStartMessage = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(START_TEXT_MAX)),
  /** Ids of the bundle's `attachments`. */
  attachments: Schema.Array(Schema.String),
});
export type MoveStartMessage = typeof MoveStartMessage.Type;

/** A branch git takes as it is: no option, no `..`, no `@{`, no control character. */
export const isMoveBranch = (name: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(name) && !/\.\.|\/\/|\/$|\.$|\.lock(?:\/|$)|\/\./.test(name);

export const ThreadBundleV1 = Schema.Struct({
  version: Schema.Literal(1),
  moveId: Schema.String.check(Schema.isPattern(MOVE_ID)),
  createdAt: Schema.String,
  source: MovePeer,
  repo: Schema.Struct({
    rootCommits: Schema.Array(GitSha),
    originUrl: Schema.NullOr(Schema.String),
    name: Schema.String,
    /** The project's own branch and commit, in the bundle: a cloud host without the project makes it from this. */
    head: Schema.optionalKey(Schema.Struct({ branch: Schema.String, sha: GitSha })),
  }),
  start: Schema.optionalKey(Schema.Array(MoveStartMessage).check(Schema.isMaxLength(START_MESSAGES_MAX))),
  /** Those of `start` from `from` on are held back there as they were here: until a time, or for the person's Send now. */
  startPause: Schema.optionalKey(Schema.Struct({ from: Size, until: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String) })),
  git: Schema.NullOr(MoveGit),
  threads: Schema.Array(MoveThreadEntry),
  card: Schema.NullOr(MoveCardEntry),
  attachments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      turnId: Schema.NullOr(Schema.String),
      /** Linked to the card (not to a thread): `card_attachments` on the source. */
      card: Schema.Boolean,
      name: Schema.String,
      mime: Schema.String,
      kind: Schema.String,
      size: Size,
      createdAt: Schema.String,
      part: PartName,
    }),
  ),
  /** Each thread's Claude session (by session id; a thread's `sessionId` names its entry). */
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String, files: Schema.Array(Schema.Struct({ rel: Schema.String, part: PartName })) })),
  parts: Schema.Array(Schema.Struct({ name: PartName, size: Size, sha256: Sha256Hex })),
});
export type ThreadBundleV1 = typeof ThreadBundleV1.Type;

/**
 * The manifest's own consistency, beyond the schema: unique part names, every reference names a
 * declared part, session paths safe, thread parents inside the bundle, exactly one root first.
 * Returns the first problem in words, or null.
 */
export const bundleProblem = (b: ThreadBundleV1): string | null => {
  const parts = new Set<string>();
  for (const p of b.parts) {
    if (parts.has(p.name)) return "duplicate part";
    parts.add(p.name);
  }
  const declared = (name: string) => parts.has(name);
  if (b.threads.length === 0) return "no thread";
  const ids = new Set(b.threads.map((t) => t.id));
  if (ids.size !== b.threads.length) return "duplicate thread";
  if (b.threads[0]?.parentId !== null) return "first thread is not a root";
  for (const t of b.threads) {
    if (!declared(t.messagesPart)) return "missing messages part";
    if (t.parentId !== null && t.parentId !== b.threads[0]?.id) return "parent outside the bundle";
    if (t.sessionId !== null && !SAFE_SESSION_ID.test(t.sessionId)) return "unsafe session id";
  }
  for (const a of b.attachments) if (!declared(a.part)) return "missing attachment part";
  if (b.git?.bundlePart != null && !declared(b.git.bundlePart)) return "missing git part";
  if (b.repo.head !== undefined && !isMoveBranch(b.repo.head.branch)) return "unsafe branch";
  const attached = new Set(b.attachments.map((a) => a.id));
  for (const m of b.start ?? []) if (m.attachments.some((id) => !attached.has(id))) return "missing start attachment";
  if (b.git !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(b.git.slug)) return "unsafe slug";
  const sessionIds = new Set<string>();
  for (const session of b.sessions) {
    if (!SAFE_SESSION_ID.test(session.sessionId)) return "unsafe session id";
    if (sessionIds.has(session.sessionId)) return "duplicate session";
    sessionIds.add(session.sessionId);
    const rels = new Set<string>();
    for (const f of session.files) {
      if (!isSessionRel(f.rel, session.sessionId)) return "unsafe session path";
      if (rels.has(f.rel)) return "duplicate session path";
      rels.add(f.rel);
      if (!declared(f.part)) return "missing session part";
    }
  }
  return null;
};

export const MOVE_DIRECTIONS = ["out", "in"] as const;
/** `finishing`: the agent ends the step it is in before the thread goes. */
export const MOVE_VIEW_STATES = ["finishing", "preparing", "transferring", "importing", "committing", "done", "failed", "cancelled"] as const;
export type MoveViewState = (typeof MOVE_VIEW_STATES)[number];

/** What a thread does on the machine it went to: `asking` waits for the person. */
export const MOVE_AWAY_STATES = ["working", "asking", "done", "failed"] as const;
export const MoveAway = Schema.Struct({
  state: Schema.Literals(MOVE_AWAY_STATES),
  /** Its question, else the first line of its last answer. */
  line: Schema.NullOr(Schema.String),
  /** `asking`: what waits there for an answer, oldest first. Absent from an older host, or when too big to send. */
  asks: Schema.optionalKey(Schema.Array(ApprovalRequest)),
  /** The first of `asks` in a few words, for the "Needs you" list; said by this machine, never by the other. */
  waiting: Schema.optionalKey(ThreadWaiting),
});
export type MoveAway = typeof MoveAway.Type;

/** What `GET /thread-move/in/<id>?after=<seq>` adds for a thread followed from where it came from. */
export const MoveNews = Schema.Struct({
  away: MoveAway,
  /** Read up to here there; `more`: ask again at once. */
  seq: Schema.Number,
  more: Schema.Boolean,
  events: Schema.Array(Schema.Struct({ turnId: Schema.String, body: Schema.Unknown })),
  /** `MoveThreadNow` and `MoveArtifactMark`s, decoded apart: what an app can't read of them never stops the rest. */
  thread: Schema.optionalKey(Schema.Unknown),
  artifacts: Schema.optionalKey(Schema.Unknown),
});
export type MoveNews = typeof MoveNews.Type;

/** What can be set on a thread while it works on another machine. */
export const MoveSettings = Schema.Struct({
  title: Thread.fields.title,
  agent: Thread.fields.agent,
  model: Thread.fields.model,
  effort: Thread.fields.effort,
  permissionMode: Thread.fields.permissionMode,
  sandbox: Thread.fields.sandbox,
});
export type MoveSettings = typeof MoveSettings.Type;

/** The thread as the machine it works on has it now (`MoveNews`' `thread`): its settings, its queue and its jobs. */
export const MoveThreadNow = Schema.Struct({
  ...MoveSettings.fields,
  queue: Thread.fields.queue,
  queuePaused: Thread.fields.queuePaused,
  queueResumesAt: Thread.fields.queueResumesAt,
  switchesTo: Thread.fields.switchesTo,
  backgroundJobs: Thread.fields.backgroundJobs,
});
export type MoveThreadNow = typeof MoveThreadNow.Type;

/** What was changed here on a thread that works there, sent with the next message or as soon as that machine is reached. */
export const MoveSettingsPatch = Schema.Struct({
  title: Schema.optionalKey(Thread.fields.title),
  agent: Schema.optionalKey(Thread.fields.agent),
  model: Schema.optionalKey(Thread.fields.model),
  /** null: the model's default. */
  effort: Schema.optionalKey(Schema.NullOr(EffortLevel)),
  permissionMode: Schema.optionalKey(Thread.fields.permissionMode),
  sandbox: Schema.optionalKey(Thread.fields.sandbox),
});
export type MoveSettingsPatch = typeof MoveSettingsPatch.Type;

/** An artifact's link, carried along so the other machine updates it instead of making a second one. */
export const MoveArtifactShare = Schema.Struct({ shareId: Schema.String, url: Schema.String, version: Size, updatedMs: Schema.Number, notes: Schema.NullOr(Schema.String) });
export type MoveArtifactShare = typeof MoveArtifactShare.Type;

/** The newest version of an artifact on one machine, and its link (`MoveNews`' `artifacts`). */
export const MoveArtifactMark = Schema.Struct({ id: Schema.String, version: Size, updatedMs: Schema.Number, share: Schema.NullOr(MoveArtifactShare) });
export type MoveArtifactMark = typeof MoveArtifactMark.Type;

/** One version of an artifact on its way between a thread's two machines: it keeps its id and number. */
export const MoveArtifact = Schema.Struct({
  artifact: Artifact,
  version: ArtifactVersion,
  files: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Uint8ArrayFromBase64 })).check(Schema.isMaxLength(ARTIFACT_MAX_FILES)),
});
export type MoveArtifact = typeof MoveArtifact.Type;

/** A file of a message sent to a thread on another machine: its id there, and here. */
export const MoveSentFile = Schema.Struct({ id: Schema.String, as: Schema.String });

/** One move as this machine's UI shows it (progress, then the outcome). */
export const ThreadMoveView = Schema.Struct({
  moveId: Schema.String,
  direction: Schema.Literals(MOVE_DIRECTIONS),
  /** This machine's thread: the source's for `out`, the new one for `in` (null until imported). */
  threadId: Schema.NullOr(Schema.String),
  /** The source thread's id (what the host's window shows) for an `in` move. */
  sourceThreadId: Schema.NullOr(Schema.String),
  title: Schema.String,
  peer: MovePeer,
  state: Schema.Literals(MOVE_VIEW_STATES),
  bytesDone: Size,
  bytesTotal: Size,
  /** Fixed words for a failure (`MOVE_COPY.errors`), null otherwise. */
  error: Schema.NullOr(Schema.String),
  /** An `out` move that finished: the thread the other machine made (an `in` move of it brought it back). */
  peerThreadId: Schema.optionalKey(Schema.String),
  /** An `out` move whose thread was sent on working: what it does there. */
  away: Schema.optionalKey(MoveAway),
  /** It comes back here by itself once it is done there. */
  home: Schema.optionalKey(Schema.Boolean),
  /** The first message of a thread made to run there, until its own copy of it shows. */
  message: Schema.optionalKey(Schema.String),
  /** What a thread made to run there waits for: the machine to be up, or its agent to be signed in there. */
  waits: Schema.optionalKey(Schema.Literals(["host", "agent"])),
  /** When it began (epoch ms). */
  at: Schema.optionalKey(Schema.Number),
});
export type ThreadMoveView = typeof ThreadMoveView.Type;

export const MOVE_REFUSALS = [
  "busy",
  "card-busy",
  "moving",
  "no-project",
  "missing-base",
  "branch-conflict",
  "slug-taken",
  "unsupported-repo",
  "shallow-repo",
  "offline",
  "refused",
  "failed",
  "agent-signed-out",
  "host-old",
  /** The cloud host was woken for it and did not start. */
  "no-wake",
  "no-agent",
] as const;
export type MoveRefusal = (typeof MOVE_REFUSALS)[number];

export class ThreadMoveRefused extends Schema.TaggedError<ThreadMoveRefused>()("ThreadMoveRefused", {
  reason: Schema.Literals(MOVE_REFUSALS),
}) {}

export const MOVE_COPY = {
  moving: "Moving to {name}… {pct}%",
  movingTo: "Moving to {name}",
  arriving: "Arriving from {name}",
  movedTo: "Moved to {name}",
  openOn: "Open on {name}",
  movedHint: "This copy is read-only",
  /** Under the banner's title while a move runs, by how far it is. */
  steps: {
    finishing: "The agent finishes its step first",
    preparing: "Getting the thread ready",
    transferring: "Copying the conversation and its files",
    transferringBranch: "Copying the conversation, the branch and its changes",
    importing: "Setting it up there",
    committing: "Almost done",
  },
  arrivingHint: "You can use it here in a moment",
  bringBack: "Bring back",
  bringingBack: "Bringing it back from {name}",
  back: "Back on this Mac",
  backHint: "The thread continues in a new copy. This older one is read-only.",
  openBack: "Open thread",
  failedTitle: "The thread didn't move",
  dismiss: "Dismiss",
  /** The menu under the composer: another machine, or another project here. */
  menu: {
    title: "Move this thread",
    search: "Move to…",
    machine: "Machine",
    project: "Project",
    noProject: "No project",
    asleep: "Asleep",
    notConnected: "Not connected",
    movedToProject: "Moved to {name}.",
    movedToNoProject: "Moved out of the project.",
  },
  /** Asked before a thread moves: what goes with it, and what the move still needs. */
  confirm: {
    title: "Move to {name}?",
    body: "The thread continues there, right where it is now.",
    hereBody: "The thread continues here, right where it is now.",
    asleepBody: "{name} is asleep. It wakes first, which can take a few minutes, and the thread then continues there.",
    sshBody: "Aftermath is set up on {name} first, over SSH. The thread then continues there.",
    conversation: "Conversation",
    turn: "1 turn",
    turns: "{n} turns",
    allOfIt: "All of it",
    branch: "Branch",
    changes: "Changed files",
    noChanges: "None",
    file: "1 file",
    files: "{n} files",
    /** A thread that works in the project's own folder: no branch moves. */
    folder: "Files",
    folderStays: "It uses {name}'s copy of the project",
    folderGoes: "The project goes too, with your changes",
    account: "{agent} account",
    move: "Move thread",
    wake: "Wake and move",
    connect: "Connect and move",
    again: "Try again",
    moving: "Moving…",
    waking: "Waking {name}…",
  },
  cancel: "Cancel",
  done: "Continued on {name}",
  /** A new thread's machine (its composer), and the notes under it. */
  start: {
    label: "Runs on: {name}",
    menu: "Where it runs",
    cloudHint: "Works while you sleep",
    starting: { title: "Starting your cloud host", note: "It can take a few minutes. Send now and it begins when the host is up." },
    connect: { title: "Connect {agent} to start on {name}", here: "Connect {agent} to start", yours: "your cloud host", note: "With your {agent} account. It takes a minute.", action: "Connect" },
    away: { title: "{name} can’t start a thread right now", action: "Open Machines" },
    failed: "The thread didn’t start on {name}. {why}",
    /** In the thread, while its first message waits. */
    waking: "Starting {name}",
    waitsHost: "It can take a few minutes. You can close this thread.",
    on: "Starting on {name}",
  },
  /** A thread that was sent to work elsewhere, on its copy here. */
  there: {
    bringBack: "Bring back to this Mac",
    asking: "{agent} needs your answer",
    /** In the "Needs you" list: a thread that starts there waits for its agent's account. */
    signIn: "Waits for you to connect its agent on {name}",
    failed: "It stopped before it was done",
    answer: "Answer",
    /** Under a message on its way, once it takes long. */
    waking: "Waking {name}. This can take a few minutes",
    reaching: "Reaching the machine",
    reachingName: "Reaching {name}",
  },
  /** In a tool of the side panel, about the machine the thread works on. */
  panel: {
    asleep: "{name} is asleep",
    asleepNote: "Wake it to see its files and use a terminal there.",
    wake: "Wake",
    waking: "Waking {name}…",
    wakingNote: "This usually takes about a minute.",
    reaching: "Connecting to {name}…",
    machines: "Open Machines",
    offline: "Its machine can't be reached right now",
  },
  /** The composer's machine picker (UI v2): where the chat runs; picking another machine moves it. */
  picker: {
    label: "Runs on {name}. Move this thread",
    labelIn: "Runs on {name}, in {project}. Move this thread",
    thisMac: "This Mac",
    yours: "Your machines",
    available: "Available",
    cloud: "Aftermath Cloud",
    cloudHint: "Keeps working while your machines sleep",
    note: "The thread, its branch and its changes move with it.",
    busy: "Stop the running turn to move the thread",
    /** The menu's first moment, before the machine list arrives. */
    loading: "Looking for your machines…",
    /** A cloud host asleep: picking it wakes it; picked again once awake, it takes the chat. */
    wake: "Asleep. It wakes first",
    /** AFT-644: an SSH host from ~/.ssh/config never connected: picking it connects, then moves the chat. */
    sshNotConnected: "SSH · not connected yet",
    sshInstalling: "Installing Aftermath on {alias}…",
    sshConnecting: "Connecting to {alias}…",
    addSsh: "Add SSH host…",
    openSettings: "Open Settings",
    openTerminal: "Open a terminal",
    signInThere: "Sign in there",
  },
  errors: {
    busy: "Stop the thread first: a turn, an approval, a queued message or a background agent is still going.",
    "card-busy": "The card is running or in the merge queue. Stop it or take it out first.",
    moving: "This thread is already moving.",
    "no-project": "The machine you are moving to doesn't have this project. Add it there, then move again.",
    "missing-base": "The project on the machine you are moving to is behind. Pull there, then move again.",
    "branch-conflict": "The machine you are moving to has this branch with other commits. Nothing was moved.",
    "slug-taken": "The machine you are moving to already has a worktree with this name. Nothing was moved.",
    "unsupported-repo": "The worktree uses submodules or is not on its own branch.",
    "shallow-repo": "This project has only part of its git history. Run git fetch --unshallow in it, then move again. Nothing was moved.",
    offline: "The machine can’t be reached right now. Try again in a moment.",
    refused: "The other machine refused the move.",
    failed: "The move failed. Nothing changed on the source.",
    "agent-signed-out": "The thread's agent isn't signed in on the other machine. Sign in to its CLI there, then move again. Nothing was moved.",
    "host-old": "Aftermath on the other machine is too old for this. Update it, then try again.",
    "no-wake": "Aftermath Cloud didn’t start. Open Machines to see why, then try again.",
    "no-agent": "That agent or model isn't available on the other machine. Pick another one.",
  } satisfies Record<MoveRefusal, string>,
  /** Sent to a thread that was working when it moved. */
  resume: "Continue where you left off.",
  arrivedActivity: "Moved from {name}, paused until you resume it",
  arrivedNotice: "Moved from {name}.",
  rootChatNotice: "Moved from {name}. It now works in this machine’s copy of the project.",
  dependsDropped: "Its dependencies stayed on {name}: {titles}",
  runLine: "Run on {name}: {kind}, {state}",
} as const;

/** AFT-645: the agents a server sign-in can start (their CLI's own login). */
export const SIGN_IN_AGENTS = ["claude", "codex", "antigravity"] as const;
export type SignInAgent = (typeof SIGN_IN_AGENTS)[number];

/**
 * `started`: the login runs and (once known) shows its link, and Codex's device code;
 * `waiting-for-code`: the login asks for the code the browser shows, to be pasted;
 * `done`: signed in there; `failed`: see `failure`.
 */
export const REMOTE_SIGN_IN_STATES = ["started", "waiting-for-code", "done", "failed"] as const;
export type RemoteSignInStateName = (typeof REMOTE_SIGN_IN_STATES)[number];

/**
 * `cli-missing`: the agent's CLI is not installed there; `exited`: the login ended without signing
 * in; `timed-out`: nobody finished it in time; `unsupported`: the other machine's Aftermath is too
 * old for a link sign-in; `offline`: it is not reachable; `gone`: no such sign-in (it ended).
 */
export const REMOTE_SIGN_IN_FAILURES = ["cli-missing", "exited", "timed-out", "unsupported", "offline", "gone"] as const;
export type RemoteSignInFailure = (typeof REMOTE_SIGN_IN_FAILURES)[number];

export const RemoteSignIn = Schema.Struct({
  id: Schema.String,
  agent: Schema.Literals(SIGN_IN_AGENTS),
  state: Schema.Literals(REMOTE_SIGN_IN_STATES),
  /** The link to open in the owner's browser; null until the login prints it. */
  url: Schema.NullOr(Schema.String),
  /** A device code to enter on that page (Codex); null when the flow has none. */
  deviceCode: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.Literals(REMOTE_SIGN_IN_FAILURES)),
  /** The login's last words when it failed (never a secret: what it printed). */
  detail: Schema.NullOr(Schema.String),
  /**
   * The account signed in keeps its login in a config folder of its own: the CLI's plain login in a
   * terminal there would sign in another one. Absent: it does not (or an older Aftermath, which
   * signs in its default account only).
   */
  ownConfig: Schema.optionalKey(Schema.Boolean),
  /** The account made there for this sign-in (`StartAgentSignIn.another`). */
  accountId: Schema.optionalKey(Schema.String),
});
export type RemoteSignIn = typeof RemoteSignIn.Type;

/** One agent's sign-in on a machine: `null` when the machine could not tell (offline, too old). */
export const HostAgentSignIn = Schema.Struct({ agent: Schema.Literals(SIGN_IN_AGENTS), signedIn: Schema.NullOr(Schema.Boolean) });
export type HostAgentSignIn = typeof HostAgentSignIn.Type;

/**
 * GitHub on a cloud host: `gh`'s sign-in there, the one of this Mac handed over when its owner says so.
 * `unavailable`: not a host for it (a team's, too old) or not reached.
 */
export const HostGithub = Schema.Struct({
  state: Schema.Literals(["connected", "signed-out", "unavailable"]),
  account: Schema.NullOr(Schema.String),
  /** Why connecting did not work: `gh` is missing or signed out on this Mac, or the host did not take it. */
  failure: Schema.optionalKey(Schema.Literals(["no-gh", "no-auth", "failed"])),
});
export type HostGithub = typeof HostGithub.Type;

export const HOST_GITHUB_COPY = {
  label: "GitHub",
  note: "With this Mac’s sign-in, for your private repositories",
  account: "Signed in as {account}",
  connect: "Connect",
  connecting: "Connecting",
  connected: "Connected",
  disconnect: "Disconnect",
  failures: {
    "no-gh": "Install the GitHub CLI (gh) on this Mac and sign in to it first.",
    "no-auth": "Run `gh auth login` in a terminal on this Mac first.",
    failed: "GitHub could not be connected. Try again.",
  } satisfies Record<NonNullable<HostGithub["failure"]>, string>,
} as const;

export const SIGN_IN_COPY = {
  agentLabel: { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" } satisfies Record<SignInAgent, string>,
  /** The note's action beside the picker, and the dialog's title. */
  action: "Sign in to {agent} on {machine}",
  title: "Sign in to {agent}",
  on: "On {machine}",
  step1: "Sign in on the page we open",
  step2: "Paste the code it gives you",
  step2Device: "Type this code on that page",
  starting: "Starting the sign-in on {machine}…",
  openLink: "Open sign-in page",
  deviceCode: "Enter this code on the page:",
  copy: "Copy",
  copied: "Copied",
  cancel: "Cancel",
  close: "Done",
  closeFailed: "Close",
  retry: "Try again",
  pasteLabel: "Code",
  submit: "Sign in",
  submitting: "Signing in…",
  command: "Or run this in a terminal:",
  sendFailed: "The code could not be sent. Try again.",
  waiting: "Waiting for the sign-in to finish on {machine}…",
  done: "Signed in to {agent} on {machine}.",
  moving: "Signed in. Moving the thread…",
  terminal: "Use a terminal instead",
  installHint: "{agent} isn't installed on {machine}. Install it there: {command}",
  signedIn: "Signed in",
  signedOut: "Signed out",
  unknown: "Unknown",
  failures: {
    "cli-missing": "{agent} isn't installed on {machine}.",
    exited: "The sign-in ended without signing in.",
    "timed-out": "The sign-in took too long and was stopped.",
    unsupported: "Aftermath on {machine} is too old for a link sign-in. Update it, or use a terminal.",
    offline: "{machine} is not reachable.",
    gone: "The sign-in has ended. Start it again.",
  } satisfies Record<RemoteSignInFailure, string>,
  install: { claude: "npm i -g @anthropic-ai/claude-code", codex: "npm i -g @openai/codex", antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash" } satisfies Record<SignInAgent, string>,
} as const;

/** Local (`HOST_ONLY`): push a thread to a paired host, watch every move, cancel one. */
export const ThreadMoveRpcs = RpcGroup.make(
  Rpc.make("MoveThreadTo", {
    payload: {
      threadId: Schema.String,
      hostId: Schema.String,
      /** A thread made to run there: its first message, sent once it has arrived. */
      start: Schema.optionalKey(MoveStartMessage),
      /** A working thread: the agent finishes its step, then goes on there. */
      running: Schema.optionalKey(Schema.Boolean),
      /** Comes back by itself once it is done. */
      home: Schema.optionalKey(Schema.Boolean),
    },
    success: Schema.Struct({ moveId: Schema.String }),
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  /** A message for a thread that works on another machine, from the copy here. */
  Rpc.make("MessageMovedThread", {
    payload: {
      threadId: Schema.String,
      text: Schema.String.check(Schema.isMaxLength(START_TEXT_MAX)),
      /** Files uploaded here: they go there with it. */
      attachmentIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_ATTACHMENTS_PER_MESSAGE))),
      /** Held back there until then (ISO). */
      sendAt: Schema.optionalKey(Schema.String),
      /** The message's own: sent again with it, it is said there once. */
      key: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ThreadMoveRefused, AttachmentRejected, DbError]),
  }),
  /** Stops what a thread does on another machine, from the copy here. */
  Rpc.make("StopMovedThread", {
    payload: { threadId: Schema.String },
    success: Schema.Void,
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  /** Answers what a thread asks on another machine (`MoveAway.asks`), from the copy here. */
  Rpc.make("AnswerMovedThread", {
    payload: { threadId: Schema.String, ...ApprovalAnswer.fields },
    success: Schema.Void,
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  /** Pulls a thread that was moved from here back from the machine it went to; it arrives as a new thread. */
  Rpc.make("BringThreadBack", {
    payload: { threadId: Schema.String },
    success: Schema.Struct({ moveId: Schema.String }),
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  Rpc.make("WatchThreadMoves", { payload: {}, success: Schema.Array(ThreadMoveView), error: DbError, stream: true }),
  Rpc.make("CancelThreadMove", { payload: { moveId: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
  /** AFT-645: starts `agent`'s own sign-in on a paired server; a failure to start is a `failed` state. */
  Rpc.make("StartAgentSignIn", {
    /** `threadId`: the chat to move there; its account is the one signed in (absent: the default). */
    payload: {
      hostId: Schema.String,
      agent: Schema.Literals(SIGN_IN_AGENTS),
      threadId: Schema.optionalKey(Schema.String),
      /** Not an account it has there: one more, made for this login. */
      another: Schema.optionalKey(Schema.Boolean),
      /** The account to sign in, by its name there. */
      account: Schema.optionalKey(Schema.String),
    },
    success: RemoteSignIn,
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("GetAgentSignIn", {
    payload: { hostId: Schema.String, signInId: Schema.String },
    success: RemoteSignIn,
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("SendAgentSignInCode", {
    payload: { hostId: Schema.String, signInId: Schema.String, code: Schema.String.check(Schema.isMaxLength(4096)) },
    success: RemoteSignIn,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * A port of the machine a thread works on, opened on this Mac's localhost: the same number when it
   * is free here, else another. A thread that works here: the port itself.
   */
  Rpc.make("OpenThreadPort", {
    payload: { threadId: Schema.String, port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })) },
    success: Schema.Struct({ port: Schema.Int }),
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  /** Each sign-in agent's state on a paired server (Settings › Machines). */
  Rpc.make("GetHostAgentSignIns", {
    payload: { hostId: Schema.String },
    success: Schema.Array(HostAgentSignIn),
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("GetHostGithub", { payload: { hostId: Schema.String }, success: HostGithub, error: Schema.Union([NotFound, DbError]) }),
  /** Hands this Mac's GitHub sign-in to the owner's own cloud host. */
  Rpc.make("ConnectHostGithub", { payload: { hostId: Schema.String }, success: HostGithub, error: Schema.Union([NotFound, DbError]) }),
  Rpc.make("DisconnectHostGithub", { payload: { hostId: Schema.String }, success: HostGithub, error: Schema.Union([NotFound, DbError]) }),
);
