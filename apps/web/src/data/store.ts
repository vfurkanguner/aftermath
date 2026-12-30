import {
  MOVE_COPY,
  type AgentId,
  type AgentInfo,
  type AttachmentRejectedReason,
  type AttachmentKind,
  type ApprovalDecision,
  type QuestionAnswers,
  type PermissionMode,
  type Project,
  isGeneralProject,
  type QueuedMessage,
  type Thread,
  type Workspace,
  DEFAULT_PERMISSION_MODE,
  titleFromPrompt,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { askNewProject } from "@/repos/new-project-store";
import { refusalOf } from "@/chat/moves";
import { accountErrorCopy } from "./account-errors";
import { ownerOnlyCopy } from "./owner-only-errors";
import { call, onConnected, startConnection } from "./connection";
import { invalidateWorkdir } from "./diff";
import { awaitUserMessage, turnCount } from "./use-thread";

/**
 * After a send's reply is lost to a socket drop, how long to wait for the reconnect's
 * replay to show whether the server got it (the connection retries every 2 s).
 */
const LOST_REPLY_CHECK_MS = 6_000;

const isDisconnected = (error: unknown): boolean => tagOf(error) === "Disconnected";

/**
 * A send whose reply never came may still have started a turn. Only a send the server
 * did not record counts as failed, so the text is never restored for a second, duplicate send.
 */
const sendLanded = async (threadId: string, text: string, turnsBefore: number, error: unknown) =>
  isDisconnected(error) && (await awaitUserMessage(threadId, text, turnsBefore, LOST_REPLY_CHECK_MS));

export interface StoreState {
  workspace: Workspace | null;
  agents: AgentInfo[];
  error: string | null;
  /** Requests of threads on other machines, answered here: gone before the next look there says so. */
  answeredThere: ReadonlyArray<string>;
}

let state: StoreState = {
  workspace: null,
  agents: [],
  error: null,
  answeredThere: [],
};
const listeners = new Set<() => void>();

const set = (patch: Partial<StoreState>): void => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const use = <T>(pick: (s: StoreState) => T): T =>
  useSyncExternalStore(subscribe, () => pick(state));

export const useWorkspace = (): Workspace | null => use((s) => s.workspace);
/** Non-reactive workspace read for event handlers and effects that should not subscribe to every emit. */
export const getWorkspace = (): Workspace | null => state.workspace;
/** Whether the first workspace snapshot has arrived. */
export const useHasWorkspace = (): boolean => use((s) => s.workspace !== null);
/** Whether the loaded workspace has any real git projects (`null` before load). */
export const useProjectsPresence = (): boolean | null =>
  use((s) => (s.workspace === null ? null : s.workspace.projects.some((e) => !isGeneralProject(e.project))));
/** Stable newline-joined real project ids so callers only re-render when the project list changes. */
export const useProjectIdsKey = (): string =>
  use((s) =>
    (s.workspace?.projects ?? [])
      .filter((e) => !isGeneralProject(e.project))
      .map((e) => e.project.id)
      .join("\n"),
  );
/** The first real project's id (the fallback of project-scoped commands). */
export const useFirstProjectId = (): string | undefined =>
  use((s) => s.workspace?.projects.find((e) => !isGeneralProject(e.project))?.project.id);

/** Structural value equality for decoded JSON records (handles nested objects/arrays like `usage`, `worktree`, `card`). */
const valueEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!valueEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  const bKeys = Object.keys(bo);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(bo, k) || !valueEqual(ao[k], bo[k])) return false;
  }
  return true;
};

/** Same keys and structurally equal values: the record did not change for a reader. */
const fieldsEqual = <T extends object>(a: T, b: T): boolean => valueEqual(a, b);

interface Picked<T> {
  workspace: Workspace | null | undefined;
  key: string | null;
  value: T | undefined;
}

/**
 * Subscribes to one record picked out of the workspace. The snapshot is the previous record
 * object while the new one is field-wise equal to it, so a workspace emit that does not change
 * this record re-renders nothing; the scan runs once per workspace object, not per read.
 */
const useWorkspaceRecord = <T extends object>(
  key: string | null,
  pick: (workspace: Workspace, key: string) => T | undefined,
): T | undefined => {
  const last = useRef<Picked<T> | null>(null);
  return useSyncExternalStore(subscribe, () => {
    const workspace = state.workspace;
    const prev = last.current;
    if (prev !== null && prev.workspace === workspace && prev.key === key) return prev.value;
    const next = key === null || workspace === null ? undefined : pick(workspace, key);
    const value =
      prev !== null && prev.value !== undefined && next !== undefined && fieldsEqual(prev.value, next)
        ? prev.value
        : next;
    last.current = { workspace, key, value };
    return value;
  });
};

interface WorkspaceIndex {
  readonly projectsById: ReadonlyMap<string, Workspace["projects"][number]>;
  readonly threadsById: ReadonlyMap<string, Thread>;
  /** Threads by the thread they hang under. */
  readonly childrenById: ReadonlyMap<string, ReadonlyArray<Thread>>;
}

const workspaceIndexCache = new WeakMap<Workspace, WorkspaceIndex>();
const workspaceIndex = (workspace: Workspace): WorkspaceIndex => {
  let cached = workspaceIndexCache.get(workspace);
  if (cached !== undefined) return cached;
  const projectsById = new Map<string, Workspace["projects"][number]>();
  const threadsById = new Map<string, Thread>();
  const childrenById = new Map<string, Thread[]>();
  for (const entry of workspace.projects) {
    projectsById.set(entry.project.id, entry);
    for (const thread of entry.threads) {
      threadsById.set(thread.id, thread);
      // A card's review thread is the board's own; a hidden thread shows only as its card's.
      if (thread.parentThreadId === null || (thread.hidden && thread.card === undefined)) continue;
      const siblings = childrenById.get(thread.parentThreadId);
      if (siblings === undefined) childrenById.set(thread.parentThreadId, [thread]);
      else siblings.push(thread);
    }
  }
  for (const siblings of childrenById.values()) siblings.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  cached = { projectsById, threadsById, childrenById };
  workspaceIndexCache.set(workspace, cached);
  return cached;
};

/**
 * Narrow derived selector over `workspace` using structural equality (`valueEqual`): computes
 * once per workspace snapshot and keeps the previous reference when structurally unchanged.
 */
export const useWorkspaceSelector = <T>(select: (workspace: Workspace | null) => T): T => {
  const last = useRef<{
    workspace: Workspace | null | undefined;
    select: (workspace: Workspace | null) => T;
    value: T;
  } | null>(null);
  const snapshot = (): T => {
    const workspace = state.workspace;
    const prev = last.current;
    if (prev !== null && prev.workspace === workspace && prev.select === select) return prev.value;
    const next = select(workspace);
    const value = prev !== null && valueEqual(prev.value, next) ? prev.value : next;
    last.current = { workspace, select, value };
    return value;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
};

const findThread = (workspace: Workspace, threadId: string): Thread | undefined =>
  workspaceIndex(workspace).threadsById.get(threadId);

const NO_CHILDREN: ReadonlyArray<Thread> = [];
/** The threads that hang under this one, oldest first; the same list while none of them changed. */
export const useChildThreads = (threadId: string): ReadonlyArray<Thread> =>
  useWorkspaceSelector(useCallback((w: Workspace | null) => (w === null ? undefined : workspaceIndex(w).childrenById.get(threadId)) ?? NO_CHILDREN, [threadId]));

/** The thread's record right now, outside React (undefined when unknown). */
export const getThreadMeta = (threadId: string): Thread | undefined =>
  state.workspace === null ? undefined : findThread(state.workspace, threadId);

/** The workspace's record of a project, outside React (undefined when unknown). */
export const getProjectMeta = (projectId: string): Project | undefined =>
  state.workspace === null ? undefined : workspaceIndex(state.workspace).projectsById.get(projectId)?.project;

/** Whether `projectId` belongs to the hidden project-free General workspace. */
export const isGeneralProjectId = (projectId: string | null | undefined): boolean =>
  projectId !== null && projectId !== undefined && isGeneralProject(getProjectMeta(projectId));

/** Whether the workspace has this project right now, outside React (false before it loads). */
export const hasProject = (projectId: string): boolean =>
  state.workspace !== null && workspaceIndex(state.workspace).projectsById.has(projectId);

/** Calls `listener` with the workspace whenever the store changes and holds one; returns the unsubscribe. */
export const onWorkspace = (listener: (workspace: Workspace) => void): (() => void) =>
  subscribe(() => {
    if (state.workspace !== null) listener(state.workspace);
  });

/** The workspace's record of a thread (undefined when unknown); stable while it is unchanged. */
export const useThreadMeta = (threadId: string | null): Thread | undefined =>
  useWorkspaceRecord(threadId, findThread);

/** The workspace's record of a project (undefined when unknown or null); stable while it is unchanged. */
export const useProject = (projectId: string | null): Project | undefined =>
  useWorkspaceRecord(projectId, (workspace, id) => workspace.projects.find((e) => e.project.id === id)?.project);
/**
 * Whether any card thread of the project is waiting for the owner's approval: the board tab's dot.
 * Read from the workspace stream, which is live even while the board panel is hidden (a hidden
 * board holds no `WatchBoard`). A boolean snapshot, so other emits re-render nothing.
 */
export const useCardAwaitsApproval = (projectId: string): boolean =>
  use((s) =>
    (s.workspace === null ? [] : (workspaceIndex(s.workspace).projectsById.get(projectId)?.threads ?? [])).some(
      (t) => t.worktree !== undefined && t.worktree.cardId !== null && t.status === "awaiting-approval",
    ),
  );
/**
 * How many of the project's cards have an agent working right now (a card chat running or waiting
 * for approval): the Board tab's count (UI v2). A number snapshot, so other emits re-render nothing.
 */
export const useCardRunsLive = (projectId: string): number =>
  use(
    (s) =>
      new Set(
        (s.workspace?.projects.find((e) => e.project.id === projectId)?.threads ?? [])
          .filter((t) => t.worktree !== undefined && t.worktree.cardId !== null && t.status !== "idle")
          .map((t) => t.worktree?.cardId),
      ).size,
  );
/** Whether any real git project exists: a boolean snapshot, so other workspace emits re-render nothing. */
export const useHasProjects = (): boolean =>
  use((s) => (s.workspace?.projects ?? []).some((e) => !isGeneralProject(e.project)));
export const useAgents = (): AgentInfo[] => use((s) => s.agents);
/** Shows `message` in the sidebar's error line. */
export const reportSidebarError = (message: string): void => set({ error: message });
export const useSidebarError = (): string | null => use((s) => s.error);

/**
 * A turn that ended (completed, failed or interrupted: any status back to `idle`) may have
 * changed its checkout, so that checkout's diff is read again, in any panel, open or not: a root
 * thread's is the project's (shared by every root thread), a card thread's is its own worktree.
 */
const invalidateEndedTurns = (before: Workspace | null, after: Workspace): void => {
  if (before === null) return;
  const prevThreads = workspaceIndex(before).threadsById;
  for (const entry of after.projects) {
    for (const t of entry.threads) {
      const prev = prevThreads.get(t.id)?.status;
      if (prev !== undefined && prev !== "idle" && t.status === "idle") invalidateWorkdir(t.projectId, t.worktree === undefined ? null : t.id);
    }
  }
};

/** The agents and their models again: a list changed on the server while connected. */
export const refreshAgents = async (): Promise<void> => {
  const r = await call((c) => c.GetAgents({}));
  if (r.ok) set({ agents: [...r.value] });
};

let started = false;
/** Opens the connection and the workspace/agents streams (idempotent). */
export const startStore = (): void => {
  if (started) return;
  started = true;
  onConnected((client) =>
    client.GetAgents({}).pipe(Effect.tap((agents) => Effect.sync(() => set({ agents: [...agents] })))),
  );
  onConnected((client) =>
    Stream.runForEach(client.WatchWorkspace({}), (workspace) =>
      Effect.sync(() => {
        const before = state.workspace;
        set({ workspace });
        invalidateEndedTurns(before, workspace);
      }),
    ),
  );
  startConnection();
};

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String((error as { _tag: unknown })._tag)
    : "Error";
const fail = (what: string, error: unknown, threadId?: string): void => {
  if (threadId !== undefined && tagOf(error) === "AttachmentRejected") {
    const e = error as { reason: AttachmentRejectedReason; attachmentId?: string; kind: AttachmentKind | null; maxBytes?: number };
    rejections.set(threadId, { reason: e.reason, attachmentId: e.attachmentId, kind: e.kind, maxBytes: e.maxBytes });
  }
  set({ error: `${what}: ${accountErrorCopy(error) ?? ownerOnlyCopy(error) ?? (tagOf(error) === "ThreadMoveRefused" ? refusalOf(error) : tagOf(error))}` });
};

export interface SendRejection {
  reason: AttachmentRejectedReason;
  attachmentId: string | undefined;
  kind: AttachmentKind | null;
  maxBytes?: number | undefined;
}
/** The attachment the server refused on a thread's last failed send, so its composer can mark it. */
const rejections = new Map<string, SendRejection>();
/** Takes (and forgets) the `AttachmentRejected` a thread's last send failed with. */
export const takeSendRejection = (threadId: string): SendRejection | null => {
  const r = rejections.get(threadId) ?? null;
  rejections.delete(threadId);
  return r;
};

/** Adds a project picked in the folder dialog (or the host's directory picker in a remote window); its id, or null on cancel or error. */
export const addProject = async (): Promise<string | null> => {
  const path = await pickFolderForHost();
  if (!path) return null;
  set({ error: null });
  const found = await call((c) => c.FindReposIn({ path }));
  if (found.ok && found.value.repos.length > 1) return askNewProject({ kind: "found", ...found.value });
  // A folder around a single repository means that repository.
  const only = found.ok ? found.value.repos[0]?.path : undefined;
  const r = await call((c) => c.AddProject({ path: only ?? path }));
  if (r.ok) return r.value.id;
  if (tagOf(r.error) === "NotGitRepo") set({ error: `Not a git repository: ${path}` });
  else fail("Could not add project", r.error);
  return null;
};

export interface StartThreadInput {
  /** Null or absent: creates a project-free General (daily activity) chat. */
  projectId: string | null;
  agent: AgentInfo["id"];
  model: string;
  /** AFT-642: the draft's effort; absent: the model's default. */
  effort?: string;
  permissionMode?: PermissionMode;
  /** The draft's chosen account (fixed for the thread's life); absent: the server's default. */
  accountId?: string;
  /**
   * Phase 10 T12: the draft's "Worktree" toggle. The server makes the chat's worktree before
   * the thread; absent or false sends today's request unchanged (no `worktree` key).
   */
  worktree?: boolean;
  /** The project's other repositories it may change; it then works in a worktree of each. */
  repos?: ReadonlyArray<string>;
  /** Another machine it starts on: the thread is made here and its first message goes there. */
  host?: { readonly id: string; readonly name: string };
  text: string;
  attachmentIds?: string[];
  /**
   * Each attachment's kind and file name, by `attachmentIds` index. Never sent: kept with an
   * unsent first message so its refilled tray labels each tag as it was (`[Image #1]`, not
   * `[File #1]`) and names each file as the owner picked it.
   */
  attachmentMeta?: ReadonlyArray<UnsentAttachmentMeta>;
  /**
   * Runs as soon as the thread exists, before its first send ends: the server already lists
   * it, so its panel must be known before the sidebar can open it a second time.
   */
  onCreated?: (threadId: string) => void;
}

/** Attachment ids of that unsent first message, kept so a refill can reattach them. */
const unsentAttachments = new Map<string, string[]>();
/** Takes (and forgets) the attachment ids of a thread's unsent first message. */
export const takeUnsentAttachments = (threadId: string): string[] => {
  const ids = unsentAttachments.get(threadId) ?? [];
  unsentAttachments.delete(threadId);
  return ids;
};
/** What the tray knew of an unsent attachment, so a refill can show it as it was. */
export interface UnsentAttachmentMeta {
  readonly kind: AttachmentKind | null;
  readonly name: string;
}
/** Their kinds and names, by the same index; taken (and forgotten) alongside. */
const unsentAttachmentMeta = new Map<string, UnsentAttachmentMeta[]>();
export const takeUnsentAttachmentMeta = (threadId: string): UnsentAttachmentMeta[] => {
  const meta = unsentAttachmentMeta.get(threadId) ?? [];
  unsentAttachmentMeta.delete(threadId);
  return meta;
};

/** Text of a first message whose send failed after its thread was created. */
const unsent = new Map<string, string>();
/** Takes (and forgets) the unsent first message of a thread, to refill its composer. */
export const takeUnsent = (threadId: string): string | null => {
  const text = unsent.get(threadId) ?? null;
  unsent.delete(threadId);
  return text;
};

/**
 * Drops a thread's unsent first message when no composer will ever take it (its draft panel
 * closed during the send): the text is forgotten and its uploads are discarded on the server.
 */
export const discardUnsent = (threadId: string): void => {
  unsent.delete(threadId);
  rejections.delete(threadId);
  unsentAttachmentMeta.delete(threadId);
  for (const attachmentId of takeUnsentAttachments(threadId)) {
    void call((c) => c.DiscardAttachment({ attachmentId }));
  }
};

/** Diagnostics, counts only: store listeners and first-message hand-overs not yet taken. */
export const storeDiagnostics = (): {
  listeners: number;
  unsentText: number;
  unsentAttachments: number;
} => ({ listeners: listeners.size, unsentText: unsent.size, unsentAttachments: unsentAttachments.size });

/** The `attachmentIds` key only when there are ids, so a text-only send is unchanged on the wire. */
const withAttachments = (ids: readonly string[] | undefined) =>
  ids !== undefined && ids.length > 0 ? { attachmentIds: [...ids] } : {};

/** §11.8's copy for a worktree chat's failed create, by `WorktreeError` reason (fixed text). */
const WORKTREE_ERROR_COPY: Readonly<Record<string, string>> = {
  "unsafe-repo": "This project's .git is not in a shape the app can trust",
  "not-git": "Not a git repository",
  "no-commits": "The repository has no commits yet",
};
const WORKTREE_ERROR_FALLBACK = "Couldn't create the worktree";

/** The toast text of a `WorktreeError`; `null` for any other error. */
const worktreeErrorCopy = (error: unknown): string | null => {
  if (tagOf(error) !== "WorktreeError") return null;
  const reason =
    typeof error === "object" && error !== null && "reason" in error && typeof error.reason === "string"
      ? error.reason
      : "";
  const copy = WORKTREE_ERROR_COPY[reason] ?? WORKTREE_ERROR_FALLBACK;
  // AFT-601: `unsafe-repo` says which check of the project's .git failed and how to fix it.
  const detail =
    typeof error === "object" && error !== null && "detail" in error && typeof error.detail === "string"
      ? error.detail
      : "";
  return detail === "" ? copy : `${copy}. ${detail}`;
};

export type StartThreadResult =
  | { status: "failed" }
  | { status: "created"; threadId: string; projectId: string; sent: boolean };

export const startThread = async (input: StartThreadInput): Promise<StartThreadResult> => {
  set({ error: null });
  const created = await call((c) =>
    c.CreateThread({
      projectId: input.projectId,
      agent: input.agent,
      model: input.model,
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      permissionMode: input.permissionMode ?? DEFAULT_PERMISSION_MODE,
      title: titleFromPrompt(input.text),
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.worktree === true && input.projectId !== null ? { worktree: true } : {}),
      ...(input.repos !== undefined && input.repos.length > 0 && input.projectId !== null ? { worktree: true, repos: [...input.repos] } : {}),
    }),
  );
  if (!created.ok) {
    // A worktree chat that could not be made: nothing was created, the draft keeps its text.
    const worktreeCopy = worktreeErrorCopy(created.error);
    if (worktreeCopy !== null) {
      set({ error: worktreeCopy });
      pushNoticeToast(worktreeCopy);
    } else {
      fail("Could not start thread", created.error);
    }
    return { status: "failed" };
  }
  const threadId = created.value.id;
  const projectId = created.value.projectId;
  input.onCreated?.(threadId);
  const { host } = input;
  const sent =
    host === undefined
      ? await call((c) => c.SendMessage({ threadId, text: input.text, ...withAttachments(input.attachmentIds) }))
      : await call((c) => c.MoveThreadTo({ threadId, hostId: host.id, start: { text: input.text, attachments: input.attachmentIds ?? [] } }));
  const ok = sent.ok || (host === undefined && (await sendLanded(threadId, input.text, 0, sent.error)));
  if (!ok) {
    if (host === undefined) fail("Could not send message", sent.error, threadId);
    else pushNoticeToast(MOVE_COPY.start.failed.replace("{name}", host.name).replace("{why}", refusalOf(sent.error)));
    unsent.set(threadId, input.text);
    unsentAttachments.set(threadId, [...(input.attachmentIds ?? [])]);
    unsentAttachmentMeta.set(threadId, [...(input.attachmentMeta ?? [])]);
  }
  // The thread stays even if the first send failed; its panel turns from draft to thread.
  return { status: "created", threadId, projectId, sent: ok };
};

export const send = async (
  threadId: string,
  text: string,
  attachmentIds: string[] = [],
): Promise<boolean> => {
  set({ error: null });
  rejections.delete(threadId);
  if (isWorkingThere(threadId)) return sentThere(sendThere(threadId, text, attachmentIds));
  const turnsBefore = turnCount(threadId);
  const r = await call((c) => c.SendMessage({ threadId, text, ...withAttachments(attachmentIds) }));
  if (r.ok) return true;
  // A turn started between this window's look and the send (a card run, another window): the
  // message waits behind it instead of being refused.
  if (tagOf(r.error) === "ThreadBusy") return queueMessage(threadId, text, attachmentIds);
  if (await sendLanded(threadId, text, turnsBefore, r.error)) return true;
  fail("Could not send message", r.error, threadId);
  return false;
};

/** The thread works on another machine: nothing said to its copy here would ever be read. */
export const isWorkingThere = (threadId: string): boolean => getThreadMeta(threadId)?.move?.state === "moved";

/** `reason`: why not, in the person's words; null when a file was refused (`takeSendRejection`). */
export type SentThere = { readonly ok: true } | { readonly ok: false; readonly reason: string | null };
/** For a caller with no place of its own for the reason. */
const sentThere = async (sent: Promise<SentThere>): Promise<boolean> => {
  const r = await sent;
  if (!r.ok && r.reason !== null) pushNoticeToast(r.reason);
  return r.ok;
};
/** A message on its way that can still be taken back. */
export interface SendHold {
  /** The server has it now, and says itself whether it can be. */
  begun: boolean;
  /** Asked to be, and whether it was: it is not said then, and holds up none after it. */
  taken?: Promise<boolean> | undefined;
}
interface ThereExtras {
  readonly sendAt?: string | undefined;
  /** The message's own: sent again with it, it is said once. */
  readonly key?: string | undefined;
  readonly hold?: SendHold | undefined;
}
/** A message for a thread that works on another machine: it goes there. */
export const sendThere = (threadId: string, text: string, attachmentIds: string[] = [], extras: ThereExtras = {}): Promise<SentThere> => {
  // One after another: two sent while that machine wakes arrive in the order they were written. One
  // that waited behind a message that was not sent is not either: it may lean on it.
  const sent = (lastThere.get(threadId) ?? Promise.resolve(SENT)).then((before) => (before.ok ? sendOneThere(threadId, text, attachmentIds, extras) : { ok: false as const, reason: before.reason ?? BEHIND }));
  const last = sent.catch(() => SENT);
  lastThere.set(threadId, last);
  void last.then(() => {
    if (lastThere.get(threadId) === last) lastThere.delete(threadId);
  });
  return sent;
};
const SENT: SentThere = { ok: true };
const BEHIND = "The message before it was not sent.";
const lastThere = new Map<string, Promise<SentThere>>();
const sendOneThere = async (threadId: string, text: string, attachmentIds: string[], { sendAt, key, hold }: ThereExtras): Promise<SentThere> => {
  if ((await hold?.taken) === true) return SENT;
  if (hold !== undefined) hold.begun = true;
  rejections.delete(threadId);
  const r = await call((c) => c.MessageMovedThread({ threadId, text, ...withAttachments(attachmentIds), ...(key === undefined ? {} : { key }), ...(sendAt === undefined ? {} : { sendAt }) }));
  if (r.ok || (await hold?.taken) === true) return SENT;
  if (tagOf(r.error) !== "AttachmentRejected") return { ok: false, reason: refusalOf(r.error) };
  // A file it did not take is marked in the composer, as here.
  fail("Could not send message", r.error, threadId);
  return { ok: false, reason: null };
};
/** Takes back one that waits for the thread's machine; false: it went already, or nobody answers. */
export const takeBackThere = async (key: string): Promise<boolean> => {
  const r = await call((c) => c.TakeBackMovedMessage({ key }));
  return r.ok && r.value;
};
/** Stops what a thread does on another machine. */
export const stopThere = async (threadId: string): Promise<void> => {
  const r = await call((c) => c.StopMovedThread({ threadId }));
  if (!r.ok) pushNoticeToast(refusalOf(r.error));
};

/**
 * Puts a message in the thread's queue (a turn is running): the server sends it once the turns
 * before it completed, or at once if the thread turned idle meanwhile. True once it is queued.
 */
export const queueMessage = async (
  threadId: string,
  text: string,
  attachmentIds: string[] = [],
  /** The queue waits until then (ISO). */
  sendAt?: string,
): Promise<boolean> => {
  set({ error: null });
  rejections.delete(threadId);
  if (isWorkingThere(threadId)) return sentThere(sendThere(threadId, text, attachmentIds, { sendAt }));
  const r = await call((c) => c.QueueMessage({ threadId, text, ...withAttachments(attachmentIds), ...(sendAt === undefined ? {} : { sendAt }) }));
  if (r.ok) return true;
  fail("Could not queue message", r.error, threadId);
  return false;
};

/** A queued message that was sent (or removed elsewhere) before this call reached it. */
const QUEUED_GONE = "That message was already sent";

/**
 * Removes a queued message for good (its attachments are discarded on the server). True once it
 * was removed; false when it was refused, already sent, or the call failed.
 */
export const removeQueued = async (threadId: string, id: string): Promise<boolean> => {
  const r = await call((c) => c.RemoveQueuedMessage({ threadId, id }));
  if (r.ok) return true;
  if (tagOf(r.error) === "NotFound") set({ error: QUEUED_GONE });
  else fail("Could not remove the queued message", r.error);
  return false;
};

/** Takes a queued message out for editing; null when it is gone (sent meanwhile) or on error. */
export const takeQueued = async (threadId: string, id: string): Promise<QueuedMessage | null> => {
  const r = await call((c) => c.TakeQueuedMessage({ threadId, id }));
  if (r.ok) return r.value;
  if (tagOf(r.error) === "NotFound") set({ error: QUEUED_GONE });
  else fail("Could not edit the queued message", r.error);
  return null;
};

/** Resumes a paused queue: its first message is sent now. */
/** Sends the first queued message; `stopTurn` stops the turn it waits for first. */
export const sendQueuedNow = async (threadId: string, stopTurn = false): Promise<void> => {
  const r = await call((c) => c.SendQueuedNow(stopTurn ? { threadId, stopTurn } : { threadId }));
  if (!r.ok) fail("Could not send the queued message", r.error);
};

/** Why an undo was refused, in the owner's words; null for another error. */
const undoRefusedCopy = (error: unknown): string | null => {
  if (tagOf(error) !== "TurnUndoRefused") return null;
  const { reason, file } = error as { readonly reason?: string; readonly file?: string };
  switch (reason) {
    case "busy":
      return "An agent is working in this folder. Undo when it is done.";
    case "moved":
      return "Nothing was undone: commits were made since.";
    case "changed":
      return `Nothing was undone: ${file === undefined ? "a file" : file} changed since.`;
    case "gone":
      return "These changes can no longer be undone.";
    default:
      return "Nothing was undone: git could not put the files back.";
  }
};

/** Puts the files a turn changed back, in `repos` alone when given; says why when it cannot. */
export const undoTurn = async (threadId: string, turnId: string, repos?: ReadonlyArray<string>): Promise<boolean> => {
  const r = await call((c) => c.UndoTurn({ threadId, turnId, ...(repos === undefined ? {} : { repos: [...repos] }) }));
  if (r.ok) {
    const thread = state.workspace === null ? undefined : findThread(state.workspace, threadId);
    if (thread !== undefined) invalidateWorkdir(thread.projectId, thread.worktree === undefined ? null : thread.id);
    return true;
  }
  const refused = undoRefusedCopy(r.error);
  if (refused === null) fail("Could not undo the changes", r.error, threadId);
  else pushNoticeToast(refused);
  return false;
};

/** Sends `text` in the place of the message that opened `turnId`; the turns since are taken back. */
export const editMessage = async (threadId: string, turnId: string, text: string, undoChanges: boolean): Promise<boolean> => {
  set({ error: null });
  const r = await call((c) => c.EditMessage({ threadId, turnId, text, ...(undoChanges ? { undoChanges } : {}) }));
  if (r.ok) return true;
  const refused = undoRefusedCopy(r.error);
  if (refused === null) fail("Could not send the message again", r.error, threadId);
  else pushNoticeToast(refused);
  return false;
};

/** A new thread that starts with this one's turns up to `turnId`; null when it could not be made. */
export const forkThread = async (threadId: string, turnId: string): Promise<Thread | null> => {
  const r = await call((c) => c.ForkThread({ threadId, turnId }));
  if (r.ok) return r.value;
  fail("Could not fork the thread", r.error, threadId);
  return null;
};

/** Makes room in the agent's context: it goes on from a summary (`SumUpThread`). */
export const sumUpThread = async (threadId: string): Promise<void> => {
  const r = await call((c) => c.SumUpThread({ threadId }));
  if (!r.ok) fail("Could not sum up the thread", r.error, threadId);
};

export const interrupt = async (threadId: string): Promise<void> => {
  if (isWorkingThere(threadId)) return stopThere(threadId);
  const r = await call((c) => c.InterruptTurn({ threadId }));
  if (!r.ok) fail("Could not stop", r.error);
};

/** AFT-571: stops one of the thread's background jobs; false when the server refused. */
export const stopBackgroundJob = async (threadId: string, jobId: string): Promise<boolean> => {
  const r = await call((c) => c.StopBackgroundJob({ threadId, jobId }));
  if (!r.ok) fail("Could not stop the job", r.error, threadId);
  return r.ok;
};

/** Stops one subagent of the thread (a background one keeps running past the turn's Stop). */
export const stopSubagent = async (threadId: string, runId: string): Promise<void> => {
  const r = await call((c) => c.StopSubagent({ threadId, runId }));
  if (!r.ok) fail("Could not stop the subagent", r.error, threadId);
};

export const getAnsweredThere = (): ReadonlyArray<string> => state.answeredThere;
export const useAnsweredThere = (): ReadonlyArray<string> => useSyncExternalStore(subscribe, () => state.answeredThere);

export const respond = async (
  threadId: string,
  requestId: string,
  decision: ApprovalDecision,
  /** A question's answers (`AskUserQuestion`), sent with `approve`. */
  answers?: QuestionAnswers,
  /** A plan (`ExitPlanMode`): the mode an approval goes on in, or what a denial asks to change. */
  plan?: { readonly mode?: PermissionMode; readonly feedback?: string },
): Promise<void> => {
  const payload = {
    threadId,
    requestId,
    decision,
    ...(answers === undefined ? {} : { answers }),
    ...(plan?.mode === undefined ? {} : { mode: plan.mode }),
    ...(plan?.feedback === undefined ? {} : { feedback: plan.feedback }),
  };
  // It asks on another machine: the answer goes there. Its card stays until it arrived (what was typed is kept when it did not).
  if (isWorkingThere(threadId)) {
    const there = await call((c) => c.AnswerMovedThread(payload));
    if (there.ok) set({ answeredThere: [...state.answeredThere, requestId] });
    else pushNoticeToast(refusalOf(there.error));
    return;
  }
  const r = await call((c) => c.RespondToApproval(payload));
  if (!r.ok && tagOf(r.error) !== "ApprovalNotPending") fail("Could not respond", r.error);
};

export type RenameResult = "ok" | "invalid" | "error";
export const rename = async (threadId: string, title: string): Promise<RenameResult> => {
  set({ error: null });
  const r = await call((c) => c.RenameThread({ threadId, title }));
  if (r.ok) return "ok";
  if (tagOf(r.error) === "InvalidTitle") return "invalid";
  fail("Could not rename", r.error);
  return "error";
};

const ACCOUNT_MOVE_REFUSED: Readonly<Record<string, string>> = {
  ThreadBusy: "Stop the running turn first, then switch the account.",
  AccountInvalid: "This thread cannot move to that account.",
  AccountNotFound: "That account is gone. Pick another one.",
};

/**
 * Moves the thread to another account from its next turn. The composer reads the stored account
 * back from the workspace stream; a refusal is shown in the sidebar's error line.
 */
export const setThreadAccount = async (threadId: string, accountId: string): Promise<boolean> => {
  set({ error: null });
  const r = await call((c) => c.SetThreadAccount({ threadId, accountId }));
  if (r.ok) return true;
  const copy = ACCOUNT_MOVE_REFUSED[tagOf(r.error)];
  if (copy !== undefined) set({ error: copy });
  else fail("Could not switch the account", r.error);
  return false;
};

/** UI v3 P8d: why archive or move-to-project was refused, in words. */
export const THREAD_ACTION_REFUSED: Readonly<Record<string, string>> = {
  ThreadBusy: "Stop the running turn first.",
  card: "A card's thread stays with its card.",
  "sub-chat": "A sub-thread stays with the thread it belongs to.",
  worktree: "This thread works in its project's worktree, so it stays in that project.",
  "has-sub-chats": "Threads hang under this one; they would stay behind.",
  "same-project": "The thread is already in that project.",
  scheduled: "A scheduled task's thread stays in the task's project.",
  InvalidPinnedFiles: "That isn't a file path in this thread's folder.",
};

const refusalText = (error: unknown): string | undefined => {
  const tag = tagOf(error);
  if (tag === "ThreadActionRefused") {
    const reason = (error as { readonly reason?: unknown }).reason;
    return typeof reason === "string" ? THREAD_ACTION_REFUSED[reason] : undefined;
  }
  return THREAD_ACTION_REFUSED[tag];
};

/** The outcome of a chat-details action: done, or why not in words. */
export type ThreadActionResult = { readonly ok: true; readonly thread: Thread } | { readonly ok: false; readonly message: string };

const threadAction = async (
  run: Parameters<typeof call<Thread, unknown>>[0],
  fallback: string,
): Promise<ThreadActionResult> => {
  const r = await call(run);
  if (r.ok) return { ok: true, thread: r.value };
  return { ok: false, message: refusalText(r.error) ?? fallback };
};

/** UI v3 P8d: archives the chat (it leaves the sidebar) or brings it back. */
export const setThreadArchived = (threadId: string, archived: boolean): Promise<ThreadActionResult> =>
  threadAction((c) => c.SetThreadArchived({ threadId, archived }), archived ? "Could not archive the thread." : "Could not unarchive the thread.");

/** UI v3 P8d: moves the chat to another project (null: project-free General workspace). */
export const moveThreadToProject = (threadId: string, projectId: string | null): Promise<ThreadActionResult> =>
  threadAction((c) => c.MoveThreadToProject({ threadId, projectId }), "Could not move the thread.");

/** UI v3 P8d: the chat's pinned files, the whole list. */
export const setThreadPinnedFiles = (threadId: string, paths: ReadonlyArray<string>): Promise<ThreadActionResult> =>
  threadAction((c) => c.SetThreadPinnedFiles({ threadId, paths: [...paths] }), "Could not change the pinned files.");

/** The owner's Later or Done mark in the sidebar's Status groups; null puts the thread back. */
export const setThreadTriage = async (
  threadId: string,
  mark: { readonly state: "done" | "later"; readonly until?: string } | null,
): Promise<void> => {
  set({ error: null });
  const r = await call((c) => c.SetThreadTriage({ threadId, mark }));
  if (!r.ok) fail("Could not mark the thread", r.error);
};

/** Everyone on the project reads the thread, or only the owner and whoever started it. */
export const setThreadShared = async (threadId: string, shared: boolean): Promise<void> => {
  set({ error: null });
  const r = await call((c) => c.SetThreadShared({ threadId, shared }));
  if (!r.ok) fail(shared ? "Could not share the thread" : "Could not make the thread private", r.error);
};

/** Pins the thread to the top of its project in the sidebar, or unpins it. True once done. */
export const setPinned = async (threadId: string, pinned: boolean): Promise<boolean> => {
  set({ error: null });
  const r = await call((c) => c.SetThreadPinned({ threadId, pinned }));
  if (!r.ok) fail(pinned ? "Could not pin the thread" : "Could not unpin the thread", r.error);
  return r.ok;
};

/** Pins or unpins the thread and keeps that part of the list as `order` has it. The thread, or null when it failed. */
export const placeThread = async (threadId: string, pinned: boolean, order: ReadonlyArray<string>): Promise<Thread | null> => {
  set({ error: null });
  const r = await call((c) => c.PlaceThread({ threadId, pinned, order: [...order] }));
  if (r.ok) return r.value;
  fail("Could not move the thread", r.error);
  return null;
};

/** Waits (2 s at most) until the workspace shows the thread pinned or not, and placed by hand when asked. */
export const awaitPlace = async (threadId: string, pinned: boolean, placed: number | null): Promise<void> => {
  for (let i = 0; i < 40; i += 1) {
    const thread = state.workspace === null ? undefined : findThread(state.workspace, threadId);
    if (thread === undefined) return;
    if ((thread.pinnedAt !== undefined) === pinned && (placed === null || thread.position === placed)) return;
    await new Promise((done) => setTimeout(done, 50));
  }
};

/**
 * Deletes the thread. Resolves `ok` once the server removed it; `busy` while a turn runs (stop it
 * first), `card` while it is the chat of a card the board still runs, `error` otherwise (shown).
 */
export type DeleteThreadResult = "ok" | "busy" | "card" | "error";
export const deleteThread = async (threadId: string): Promise<DeleteThreadResult> => {
  set({ error: null });
  const r = await call((c) => c.DeleteThread({ threadId }));
  if (r.ok) return "ok";
  const tag = tagOf(r.error);
  if (tag === "ThreadBusy") return "busy";
  if (tag === "ThreadOnActiveCard") return "card";
  fail("Could not delete the thread", r.error);
  return "error";
};

/**
 * Sets the thread's sandbox. Resolves true only when the server stored it; the UI reads the
 * stored value back from the workspace stream, never from this call's intent.
 */
export const setThreadSandbox = async (threadId: string, sandbox: "on" | "off"): Promise<boolean> => {
  const r = await call((c) => c.SetThreadSandbox({ threadId, sandbox }));
  if (!r.ok) fail("Could not change the sandbox", r.error);
  return r.ok;
};

/** AFT-642: the thread's effort from its next turn (null: the model's default). */
export const setThreadEffort = async (threadId: string, effort: string | null): Promise<void> => {
  const r = await call((c) => c.SetThreadEffort({ threadId, effort }));
  if (!r.ok) fail("Could not change effort", r.error);
};

/**
 * AFT-651: switches a thread's agent and model (`SetThreadAgent`). The same agent's model applies
 * from the next turn; another agent's starts a fresh session with a context handoff on the next
 * message. A refusal (a turn or a background job runs) is said in its own words. True once done.
 */
export const setThreadAgent = async (
  threadId: string,
  p: { readonly agent: AgentId; readonly model: string; readonly effort?: string | null; readonly accountId?: string; readonly whenDone?: boolean },
): Promise<boolean> => {
  set({ error: null });
  const r = await call((c) => c.SetThreadAgent({ threadId, ...p }));
  if (r.ok) return true;
  if (tagOf(r.error) === "AgentSwitchRefused") set({ error: (r.error as { message: string }).message });
  else fail("Could not switch the model", r.error);
  return false;
};

const LAST_EFFORT_KEY = "aftermath.lastEffort";
/** AFT-642: the effort picked last for `agent`'s `model`, for a new draft on it; null: none kept. */
export const lastEffortFor = (agent: string, model: string): string | null => {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(LAST_EFFORT_KEY) ?? "{}");
    const v = typeof all === "object" && all !== null ? (all as Record<string, unknown>)[`${agent}/${model}`] : undefined;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
};
/** AFT-642: remembers the effort picked for `agent`'s `model`. */
export const rememberEffort = (agent: string, model: string, effort: string): void => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(LAST_EFFORT_KEY) ?? "{}");
    const all = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    localStorage.setItem(LAST_EFFORT_KEY, JSON.stringify({ ...all, [`${agent}/${model}`]: effort }));
  } catch {
    // Storage off: the effort is not remembered.
  }
};

const NEW_CHAT_AGENT_KEY = "aftermath.newChatAgent";
const newChatAgentListeners = new Set<() => void>();
const readNewChatAgent = (): string | null => {
  try {
    return localStorage.getItem(NEW_CHAT_AGENT_KEY);
  } catch {
    return null;
  }
};
let newChatAgentValue: string | null = readNewChatAgent();
/**
 * The agent new chats start on: the one whose account the owner picked last (the sidebar's account
 * menu, a draft's account picker). Null: none picked yet (the first available agent).
 */
export const newChatAgentNow = (): string | null => newChatAgentValue;
export const setNewChatAgent = (agent: string): void => {
  if (newChatAgentValue === agent) return;
  newChatAgentValue = agent;
  try {
    localStorage.setItem(NEW_CHAT_AGENT_KEY, agent);
  } catch {
    // Storage off: kept for this window only.
  }
  for (const l of newChatAgentListeners) l();
};
const subscribeNewChatAgent = (l: () => void): (() => void) => {
  newChatAgentListeners.add(l);
  return () => newChatAgentListeners.delete(l);
};
export const useNewChatAgent = (): string | null => useSyncExternalStore(subscribeNewChatAgent, newChatAgentNow);
/** The agent a new chat starts on: the one picked last when it is still available, else the first. */
export const newChatAgentOf = <A extends { readonly id: string }>(agents: ReadonlyArray<A>, preferred: string | null): A | undefined =>
  (preferred === null ? undefined : agents.find((a) => a.id === preferred)) ?? agents[0];

export const setMode = async (threadId: string, mode: PermissionMode): Promise<void> => {
  const r = await call((c) => c.SetPermissionMode({ threadId, mode }));
  if (!r.ok) fail("Could not change mode", r.error);
};
