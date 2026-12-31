import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { AccessRemoved, DbError, NotFound } from "./errors.js";
import type { AftermathRpcs } from "./rpc.js";
import { PROJECT_PERMISSIONS } from "./team-permissions.js";
import { ThreadMoveRefused } from "./thread-move.js";

export { AccessRemoved } from "./errors.js";

/*
 * Remote access, the access table (remote-access spec, "Access table, project grants and
 * attribution"). Every RPC tag the server serves has exactly one class; a tag without one (or a
 * class without a tag) fails the server's boot. The classes say who may call a tag over the LAN:
 *
 * - `host-only`: nobody remote (access management, the host's sign-in, Claude accounts,
 *   diagnostics, shell actions, layouts — a remote window keeps its layout on its own Mac);
 * - `owner-remote`: the owner's own remote Macs only (app-wide settings, adding projects, the host
 *   directory picker, making and deleting Aftermath's own simulators);
 * - `project`: the owner's Macs; another account only when `resolve` maps the payload to a project
 *   it was granted. A resolver reads the project from the server's own rows (a thread, card,
 *   terminal or worktree id), never from a client-supplied project id alone;
 * - `filtered`: the owner's Macs unfiltered; another account sees only its granted projects;
 * - `open`: any paired device (the app's version, the caller's own account and grants, uploads —
 *   an upload records its account, and only that account may use it later).
 *
 * A refusal is `NotFound`, the same tag and fields an id that does not exist gets, so a person
 * cannot probe for projects. The loopback app (this Mac's own window) is never limited.
 */

export const RESOLVER_IDS = [
  /** `projectId` (and, when given, a `threadId` of that same project). */
  "project",
  "thread",
  /** `threadId`, and every `attachmentIds` entry must be the caller's own upload. */
  "thread-attachments",
  "card",
  /** `cardId`, and `attachmentId` must be the caller's own upload. */
  "card-attachment",
  "terminal",
  "worktree",
  /** An approval: the thread it is pending in. */
  "approval",
  /** `GrantMedia`'s source: an attachment (its thread, card or uploader), a thread path or a card's report. */
  "media-source",
  /** `attachmentId`: as `media-source`'s attachment (its thread, card or uploader). */
  "attachment",
  /**
   * Task 12, the device panel: `chatKey`, a thread of the project (a draft chat has no project yet,
   * so it is the owner's only).
   */
  "chat-key",
  /** `deviceSessionId`: the live session's owning chat, and so that chat's project. */
  "device-session",
  /** `TakeOverDevice`: the session's project, and `chatKey` (where it goes) must be granted too. */
  "device-take-over",
  /** `id`: a design, and so its project; one made in a chat not shared with the caller is a missing one. */
  "design",
] as const;
export type ResolverId = (typeof RESOLVER_IDS)[number];

export const FILTER_IDS = [
  /** `WatchWorkspace`: granted projects only, again on every grant change. */
  "workspace",
  /** `Search`: hits in granted projects only; a scope outside them is `NotFound`. */
  "search",
  /** `ListBookmarks`: bookmarks of granted projects only. */
  "bookmarks",
  /** Usage: per-project rows of granted projects only; cross-project totals are the owner's. */
  "usage",
  /** `WatchAgentStarts`: granted projects only. */
  "agent-starts",
  /** `ListTerminals`: none for a person (every terminal is the owner's shell, remote final wave I3). */
  "terminals",
  /** `ReportPresence`: threads, cards and boards of granted projects only. */
  "presence",
  /**
   * Task 12, `ListDevices`: devices held (or being booted) by chats of granted projects, and free
   * ones; the device handler narrows it (it knows each device's holder).
   */
  "devices",
] as const;
export type FilterId = (typeof FILTER_IDS)[number];

export type AccessClass =
  | { readonly kind: "host-only" }
  | { readonly kind: "owner-remote" }
  | { readonly kind: "project"; readonly resolve: ResolverId }
  | { readonly kind: "filtered"; readonly filter: FilterId }
  | { readonly kind: "open" };

/** The registry key of a stream an account holds app-wide (revocation ends it, an ungrant does not). */
export const APP_SCOPE = "app";

/** The most entries `ListHostDirectory` returns (directories only, sorted by name). */
export const HOST_DIRECTORY_MAX_ENTRIES = 2000;

/** Plan copy (exact). */
export const ACCESS_COPY = {
  removed: "Access to {project} was removed",
} as const;
export const accessRemovedCopy = (project: string): string => ACCESS_COPY.removed.replace("{project}", project);

// ---------------------------------------------------------------- schemas

export const RemoteSelfEvent = Schema.Union([
  /** First, once: who the host says the caller is, and the projects it may see (the owner: all). */
  Schema.Struct({
    type: Schema.Literal("self"),
    accountId: Schema.String,
    name: Schema.String,
    isOwner: Schema.Boolean,
    grants: Schema.Array(Schema.String),
  }),
  /** After every grant change of the caller's account. */
  Schema.Struct({
    type: Schema.Literal("access-changed"),
    granted: Schema.Array(Schema.String),
    removed: Schema.Array(Schema.String),
  }),
]);
export type RemoteSelfEvent = typeof RemoteSelfEvent.Type;

export const HostDirectoryEntry = Schema.Struct({
  name: Schema.String,
  /** Absolute and real (symlinks resolved): what `AddProject` takes. */
  path: Schema.String,
  /** Holds a `.git`: `AddProject` will accept it. */
  git: Schema.Boolean,
});
export type HostDirectoryEntry = typeof HostDirectoryEntry.Type;

export const HostDirectory = Schema.Struct({
  path: Schema.String,
  parent: Schema.NullOr(Schema.String),
  entries: Schema.Array(HostDirectoryEntry),
  /** More than `HOST_DIRECTORY_MAX_ENTRIES` directories: the rest were left out. */
  truncated: Schema.Boolean,
});
export type HostDirectory = typeof HostDirectory.Type;

/** The most repositories `FindRepos` answers with (the most recently changed first). */
export const FOUND_REPOS_MAX = 60;

/** A git repository found on the host's disk (onboarding's Projects step). */
export const FoundRepo = Schema.Struct({
  name: Schema.String,
  /** Absolute and real: what `AddProject` takes. */
  path: Schema.String,
  /** `origin`'s URL as `host/owner/repo` (see `normalizeGitRemote`); null without one. */
  remote: Schema.NullOr(Schema.String),
  /** When its `.git` last changed (epoch ms): the list's order. */
  changedAt: Schema.Number,
});
export type FoundRepo = typeof FoundRepo.Type;

/**
 * Why `CloneRepo` cloned nothing: `invalid` (not a repository: `owner/repo` on GitHub, or an https or ssh address),
 * `exists` (a folder of that name is already in the code folder), `failed` (git could not clone it:
 * no such repository, no access, no network).
 */
export const CLONE_FAILURES = ["invalid", "exists", "failed"] as const;
export class CloneFailed extends Schema.TaggedError<CloneFailed>()("CloneFailed", {
  reason: Schema.Literals(CLONE_FAILURES),
}) {}

/** The most repositories `ListGithubRepos` answers with (the most recently pushed first). */
export const GITHUB_REPOS_MAX = 1000;

/** A GitHub repository the owner's `gh` account can clone. */
export const GithubRepo = Schema.Struct({
  /** `owner/repo`: what `CloneRepo` takes. */
  name: Schema.String,
  private: Schema.Boolean,
  /** ISO time of the last push; null when nothing was pushed. */
  pushedAt: Schema.NullOr(Schema.String),
});
export type GithubRepo = typeof GithubRepo.Type;

/** The repositories, or why there is no list: no GitHub CLI, not signed in to it, or it failed. */
export const GithubRepos = Schema.Struct({
  state: Schema.Literals(["ok", "no-gh", "no-auth", "error"]),
  repos: Schema.Array(GithubRepo),
});
export type GithubRepos = typeof GithubRepos.Type;

/**
 * A git remote URL as `host/owner/repo` (lower case, no scheme, user, port or `.git`), so the
 * SSH and HTTPS forms of one repository read the same: `git@github.com:Acme/api.git` and
 * `https://github.com/acme/api` are both `github.com/acme/api`. Null when it is not one.
 */
export const normalizeGitRemote = (url: string): string | null => {
  const t = url.trim();
  if (t === "") return null;
  // scp-like `user@host:path` (no scheme)
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(t);
  let host: string;
  let path: string;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && scp !== null) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(t);
    if (m === null) return null;
    host = m[1]!;
    path = m[2]!;
  }
  const clean = path.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/^\/+/, "");
  if (clean === "" || !clean.includes("/")) return null;
  return `${host}/${clean}`.toLowerCase();
};

export const GrantChange = Schema.Struct({
  granted: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
});
export type GrantChange = typeof GrantChange.Type;

export const AccessRpcs = RpcGroup.make(
  /**
   * The caller's own account as the host knows it: one `self`, then an `access-changed` after each
   * grant change. Ends with `AccessRemoved{ projectId: "app" }` when the account or device is
   * revoked. This Mac's own window has no remote account: `NotFound`.
   */
  Rpc.make("WatchRemoteSelf", { payload: {}, success: RemoteSelfEvent, error: NotFound, stream: true }),
  /**
   * The host's directories, for adding a project from a remote Mac (the owner's only): `path`
   * absolute, the host's home when absent. A path that is not a readable directory is `NotFound`.
   */
  Rpc.make("ListHostDirectory", {
    payload: { path: Schema.optionalKey(Schema.String) },
    success: HostDirectory,
    error: NotFound,
  }),
  /**
   * Onboarding's Projects step: git repositories on the host's disk, the most recently changed
   * first (at most `FOUND_REPOS_MAX`). Looks in the home's usual code folders and in `near`
   * (absolute folders whose children are looked at too: the added projects' parents). Never
   * descends into a repository, a hidden folder or `node_modules`; bounded in depth and time.
   */
  Rpc.make("FindRepos", {
    payload: { near: Schema.optionalKey(Schema.Array(Schema.String)) },
    success: Schema.Array(FoundRepo),
  }),
  /**
   * Onboarding's Projects step, "Clone from GitHub": clones `repo` (`owner/repo`, or its https or
   * ssh URL on github.com) into the home's code folder (`~/Developer`, or the first usual one that
   * exists) and answers the new repository, ready for `AddProject`. Runs git without a prompt.
   */
  Rpc.make("CloneRepo", {
    payload: { repo: Schema.String },
    success: FoundRepo,
    error: CloneFailed,
  }),
  /**
   * The repositories "Clone from GitHub" offers: every one the host's `gh` account owns, collaborates
   * on or reaches through an organization (at most `GITHUB_REPOS_MAX`). The token stays inside `gh`.
   */
  Rpc.make("ListGithubRepos", { payload: {}, success: GithubRepos }),
  /**
   * The host owner sets the projects a non-owner account may use (host-only). Ungranted projects
   * end that account's streams in them within `REMOTE_REVOKE_REACH_MS`; every change reaches the
   * account's filtered streams and `WatchRemoteSelf` without a reconnect.
   */
  Rpc.make("SetGrants", {
    payload: {
      accountId: Schema.String,
      projectIds: Schema.Array(Schema.String),
      /**
       * Cloud 4: what these grants allow (`team-permissions.ts`; its project part). Omitted: kept
       * grants keep theirs, new ones allow reading, writing and managing the board.
       */
      permissions: Schema.optionalKey(Schema.Array(Schema.Literals(PROJECT_PERMISSIONS))),
    },
    success: GrantChange,
    error: Schema.Union([NotFound, DbError]),
  }),
);

/**
 * The guard on every RPC (one middleware over the served group): reads the caller (this Mac's own
 * window, or a paired device) and the tag's class. Its failures are part of every RPC's errors, so
 * a client decodes them on any tag. `ThreadMoveRefused`: the thread works on another machine, which
 * could not be reached to do it there.
 */
export class AccessGuard extends RpcMiddleware.Service<AccessGuard>()("aftermath/AccessGuard", {
  error: Schema.Union([NotFound, AccessRemoved, ThreadMoveRefused]),
}) {}

// ---------------------------------------------------------------- the table

type TagsOf<G> = RpcGroup.Rpcs<G>["_tag"];
/** Every tag the server serves: the app's group and the access group. */
export type AftermathRpcTag = TagsOf<typeof AftermathRpcs> | TagsOf<typeof AccessRpcs>;

const HOST_ONLY: AccessClass = { kind: "host-only" };
const OWNER_REMOTE: AccessClass = { kind: "owner-remote" };
const OPEN: AccessClass = { kind: "open" };
const project = (resolve: ResolverId): AccessClass => ({ kind: "project", resolve });
const filtered = (filter: FilterId): AccessClass => ({ kind: "filtered", filter });

export const REMOTE_ACCESS: Record<AftermathRpcTag, AccessClass> = {
  // app
  GetAppInfo: OPEN,
  GetServerStats: HOST_ONLY,
  // chat
  GetAgents: OPEN,
  // The handler shows accounts to the owner only; a grantee's chat runs on the host's default.
  GetNewChatOptions: OPEN,
  WatchWorkspace: filtered("workspace"),
  AddProject: OWNER_REMOTE,
  CreateThread: project("project"),
  RenameThread: project("thread"),
  // A grantee reaches the thread; the handler then refuses a non-owner (`OwnerOnlySetting`).
  SetThreadPinned: project("thread"),
  PlaceThread: project("thread"),
  SetThreadTriage: project("thread"),
  SetThreadShared: project("thread"),
  SetThreadAccount: project("thread"),
  ListThreadAccounts: OWNER_REMOTE,
  // UI v3 P8d: the handlers refuse a non-owner (`OwnerOnlySetting`), as pins do.
  SetThreadArchived: project("thread"),
  MoveThreadToProject: project("thread"),
  SetThreadPinnedFiles: project("thread"),
  DeleteThread: project("thread"),
  SetPermissionMode: project("thread"),
  SetThreadSandbox: project("thread"),
  SetThreadEffort: project("thread"),
  SetThreadAgent: project("thread"),
  SendMessage: project("thread-attachments"),
  // The queue is the thread's: whoever may send in it may queue. This class only admits the
  // thread; who may edit, remove or send now a given message is checked per message on the server
  // (`message-queue.ts`, `mayAct`: the owner, or the account that queued it), so nothing may rely
  // on the access class alone for that.
  QueueMessage: project("thread-attachments"),
  RemoveQueuedMessage: project("thread"),
  TakeQueuedMessage: project("thread"),
  SendQueuedNow: project("thread"),
  InterruptTurn: project("thread"),
  EditMessage: OWNER_REMOTE,
  ForkThread: OWNER_REMOTE,
  SumUpThread: OWNER_REMOTE,
  // Spends the owner's account.
  SummarizeThread: OWNER_REMOTE,
  // Writes the owner's files with no agent and no approval in between.
  UndoTurn: OWNER_REMOTE,
  StopSubagent: project("thread"),
  StopBackgroundJob: project("thread"),
  RespondToApproval: project("approval"),
  SubscribeThread: project("thread"),
  // media: uploads are open, recorded with the uploader's account
  BeginAttachment: OPEN,
  AppendAttachmentChunk: OPEN,
  CommitAttachment: OPEN,
  DiscardAttachment: OPEN,
  GrantMedia: project("media-source"),
  PreviewAttachment: project("attachment"),
  // Opens the file in an app on the host: nothing a paired device could see.
  OpenAttachment: HOST_ONLY,
  // HTML render: a thread's own files and blocks
  GrantHtmlRender: project("thread"),
  GrantHtmlBlock: project("thread"),
  // MCP Apps: views render in this Mac's window only (`/frame` is loopback-only); their clicks are the owner's.
  OpenMcpApp: HOST_ONLY,
  McpAppCallTool: HOST_ONLY,
  McpAppReadResource: HOST_ONLY,
  McpAppMessage: HOST_ONLY,
  McpAppModelContext: HOST_ONLY,
  // MCP servers (Settings, per project): commands that run on this Mac and their secrets; the owner's own window only.
  ListMcpServers: HOST_ONLY,
  SaveMcpServer: HOST_ONLY,
  SetMcpServerEnabled: HOST_ONLY,
  RemoveMcpServer: HOST_ONLY,
  PreviewMcpShare: HOST_ONLY,
  ShareMcpServer: HOST_ONLY,
  // Skills and Plugins (UI v2): the owner's ~/.claude and its settings.json; the owner's own window only.
  ListSkills: HOST_ONLY,
  // AFT-587: a chat's "/" menu (the iPhone composer reads it too).
  ListComposerCommands: project("thread"),
  ListDraftCommands: project("project"),
  SetSkillEnabled: HOST_ONLY,
  CreateSkill: HOST_ONLY,
  ListPlugins: HOST_ONLY,
  SetPluginEnabled: HOST_ONLY,
  AddPluginRepo: HOST_ONLY,
  // dock: layouts live on the client
  GetLayout: HOST_ONLY,
  SaveLayout: HOST_ONLY,
  GetProjectHead: project("project"),
  GetProjectGitStatus: project("project"),
  UndoLastGitMove: OWNER_REMOTE,
  FetchProjectNow: OWNER_REMOTE,
  // diagnostics
  GetDiagnostics: HOST_ONLY,
  // terminal
  OpenTerminal: project("project"),
  AttachTerminal: project("terminal"),
  HoldTerminal: project("terminal"),
  WriteTerminal: project("terminal"),
  ResizeTerminal: project("terminal"),
  CloseTerminal: project("terminal"),
  ListTerminals: filtered("terminals"),
  // ports (status bar, 2026-12-15): this Mac's listening ports; a row opens localhost on the host.
  ListPorts: OWNER_REMOTE,
  RevealPortFolder: HOST_ONLY,
  // the status bar's Resources: the host's own processes and folders
  SampleResources: HOST_ONLY,
  StopOrphanProcess: HOST_ONLY,
  ScanWorkspaceSpace: HOST_ONLY,
  // review
  GetDiffSummary: project("thread"),
  GetDiff: project("thread"),
  // usage
  GetUsageSummary: filtered("usage"),
  WatchUsage: filtered("usage"),
  // UI 3: the owner's plan limits; the check starts the CLI on the host with an account's login.
  WatchPlanLimits: OWNER_REMOTE,
  CheckPlanUsage: HOST_ONLY,
  // board
  WatchAgentStarts: filtered("agent-starts"),
  WatchBoard: project("project"),
  CreateCard: project("project"),
  GetCard: project("card"),
  GetCardWorkflow: project("card"),
  GetBoardWorkflow: project("project"),
  UpdateCard: project("card"),
  MoveCard: project("card"),
  UndoStart: project("card"),
  // 2026-12-07: archiving and restoring a card is the owner's.
  SetCardArchived: OWNER_REMOTE,
  SetCardRisk: OWNER_REMOTE,
  // AFT-609: the acceptance-test gate and its OK are the owner's.
  SetAcceptanceGate: OWNER_REMOTE,
  ApproveAcceptanceTests: OWNER_REMOTE,
  // Comments on cards: anyone the card's project is shared with comments, under their own name.
  AddCardComment: project("card"),
  // Card fields: priority (Urgent included) and type are the owner's to set.
  SetCardFields: OWNER_REMOTE,
  // Card keys: the project's key is the owner's to change.
  SetProjectKey: OWNER_REMOTE,
  // Ticket import: bringing tickets onto the board is the owner's.
  ImportTickets: OWNER_REMOTE,
  ResumeCard: project("card"),
  StopCard: project("card"),
  ResumeCardNow: project("card"),
  ResumeAllPaused: project("project"),
  AddCardImage: project("card-attachment"),
  RemoveCardImage: project("card"),
  RemoveWorktree: project("card"),
  RecreateWorktree: project("card"),
  ListOrphanWorktrees: project("project"),
  ListAllowedFolders: OWNER_REMOTE,
  RemoveAllowedFolder: OWNER_REMOTE,
  RemoveOrphanWorktree: project("worktree"),
  RemoveThreadWorktree: project("thread"),
  RecreateThreadWorktree: project("thread"),
  DeleteCard: project("card"),
  GetBoardSettings: OWNER_REMOTE,
  SetBoardSettings: OWNER_REMOTE,
  // P7b: anyone on the board sees its columns; what runs in them is the owner's.
  GetBoardColumns: project("project"),
  SetBoardColumns: OWNER_REMOTE,
  // P7f: anyone on the board sees its rules; what they do (moves, runs, notifications) is the owner's.
  GetBoardRules: project("project"),
  SetBoardRules: OWNER_REMOTE,
  // C1 dispatcher: anyone on the board sees the switch; turning it on starts runs by itself: the owner's.
  GetBoardAutoPull: project("project"),
  SetBoardAutoPull: OWNER_REMOTE,
  // C3: merging, reverting and pausing move the owner's branch: the owner's only.
  MergeCard: OWNER_REMOTE,
  CloseMergedCard: OWNER_REMOTE,
  RevertCardMerge: OWNER_REMOTE,
  SetMergeQueuePaused: OWNER_REMOTE,
  GetMergeSettings: OWNER_REMOTE,
  SetMergeSettings: OWNER_REMOTE,
  // UI v3 board setup: the merge checks and what runs in a worktree are the owner's.
  DetectBoardSetup: OWNER_REMOTE,
  ApplyBoardSetup: OWNER_REMOTE,
  // Board setup by an agent: it runs a turn in the project and proposes what the board runs.
  StartBoardSetupAgent: OWNER_REMOTE,
  GetBoardSetupAgent: OWNER_REMOTE,
  CancelBoardSetupAgent: OWNER_REMOTE,
  // UI v3 P8a: archiving, the icon, duplicating and the dry run (it runs the setup) are the owner's.
  SetBoardArchived: OWNER_REMOTE,
  RemoveProject: OWNER_REMOTE,
  SetBoardIcon: OWNER_REMOTE,
  DuplicateBoard: OWNER_REMOTE,
  DryRunBoardSetup: OWNER_REMOTE,
  GetTestSettings: project("project"),
  SetUpE2e: project("card"),
  OpenTestReport: project("card"),
  SetTestSettings: project("project"),
  GetBoardPresets: project("project"),
  // The handler refuses a remote non-owner (`OwnerOnlySetting`): presets steer the owner's runs.
  SetBoardPresets: project("project"),
  // C0 trust §2: which host env reaches sandboxed agents is the owner's alone.
  GetAgentEnvAllow: OWNER_REMOTE,
  SetAgentEnvAllow: OWNER_REMOTE,
  GetAllowedHosts: OWNER_REMOTE,
  SetAllowedHosts: OWNER_REMOTE,
  GetAgentDenyRules: OWNER_REMOTE,
  SetAgentDenyRules: OWNER_REMOTE,
  // AFT-612: which of the owner's plugins board runs load is the owner's alone.
  GetBoardRunSetup: OWNER_REMOTE,
  SetBoardRunPlugins: OWNER_REMOTE,
  // Codex as a second agent: which agent runs and reviews the owner's cards is the owner's.
  GetBoardAgents: project("project"),
  SetBoardAgents: OWNER_REMOTE,
  // Goals 3: planning a goal starts an agent run and approving it makes cards: the owner's.
  PlanGoal: OWNER_REMOTE,
  GetGoalPlan: OWNER_REMOTE,
  SaveGoalPlan: OWNER_REMOTE,
  ApproveGoalPlan: OWNER_REMOTE,
  DiscardGoalPlan: OWNER_REMOTE,
  GetGoalSettings: project("project"),
  SetGoalSettings: OWNER_REMOTE,
  // Metrics 1: the board's numbers carry costs: the owner's.
  BoardMetrics: OWNER_REMOTE,
  // Metrics 2: the daily reports carry costs too.
  BoardReports: OWNER_REMOTE,
  // Claude accounts: the host's
  WatchAccounts: HOST_ONLY,
  CreateAccount: HOST_ONLY,
  RenameAccount: HOST_ONLY,
  SetDefaultAccount: HOST_ONLY,
  RemoveAccount: HOST_ONLY,
  RelinkAccountSetup: HOST_ONLY,
  CheckAccountLogin: HOST_ONLY,
  SetAccountApiKey: HOST_ONLY,
  GetAccountApiKey: HOST_ONLY,
  SetAntigravitySignIn: HOST_ONLY,
  GetAntigravitySignIn: HOST_ONLY,
  OpenAccountTerminal: HOST_ONLY,
  // Where pull requests live besides GitHub: the host's own sign-ins
  ListForgeAccounts: HOST_ONLY,
  ConnectForge: HOST_ONLY,
  DisconnectForge: HOST_ONLY,
  // Onboarding: which agents this Mac has (file paths: the host's)
  DetectAgents: HOST_ONLY,
  // settings and the shell
  WatchSettings: OWNER_REMOTE,
  UpdateSettings: OWNER_REMOTE,
  // Computer use (card 2026-12-11): the owner's grants of their own Mac's apps.
  WatchComputerUse: OWNER_REMOTE,
  RevokeComputerApp: OWNER_REMOTE,
  ComputerPermissions: OWNER_REMOTE,
  ReportPresence: filtered("presence"),
  WatchViewers: project("project"),
  WatchShellEvents: HOST_ONLY,
  WatchRemoteNotifications: OWNER_REMOTE,
  SendTestNotification: HOST_ONLY,
  InstallReleaseUpdate: HOST_ONLY,
  CheckReleaseUpdate: HOST_ONLY,
  // search and bookmarks
  Search: filtered("search"),
  ListBookmarks: filtered("bookmarks"),
  SetBookmark: project("thread"),
  // Shared boards: the owner's own cloud account decides which organization board a project joins.
  GetBoardSharing: OWNER_REMOTE,
  JoinSharedBoard: OWNER_REMOTE,
  ShareBoard: OWNER_REMOTE,
  KeepBoardLocal: OWNER_REMOTE,
  // Notes (side panel): per project and Global, so not one project's; the owner's own Macs only.
  ListNotes: OWNER_REMOTE,
  CreateNote: OWNER_REMOTE,
  UpdateNote: OWNER_REMOTE,
  SetNotePinned: OWNER_REMOTE,
  SetNoteArchived: OWNER_REMOTE,
  // Artifacts (side panel): what the owner's agents made. A design is worked on together: a project's
  // people see and change it, in a host's window too, which shows its screens from its own Mac. A person's
  // list holds only designs. The rest shows in this Mac's own window (`/frame` is loopback-only).
  ListArtifacts: project("project"),
  GetArtifact: project("design"),
  ReadDesignScreen: project("design"),
  WatchDesign: project("design"),
  PointInDesign: project("design"),
  GrantArtifact: HOST_ONLY,
  GetDesign: project("design"),
  EditDesign: project("design"),
  GetWhiteboard: HOST_ONLY,
  EditWhiteboard: HOST_ONLY,
  GetPdf: HOST_ONLY,
  EditPdf: HOST_ONLY,
  PrintArtifact: HOST_ONLY,
  ExportArtifact: HOST_ONLY,
  FindInDesign: project("design"),
  GetDesignSystem: HOST_ONLY,
  EditDesignSystem: HOST_ONLY,
  GetSheet: HOST_ONLY,
  EditSheet: HOST_ONLY,
  RestoreArtifact: project("design"),
  ShareArtifact: HOST_ONLY,
  UnshareArtifact: HOST_ONLY,
  GetArtifactSharing: HOST_ONLY,
  SetArtifactSharing: HOST_ONLY,
  // The owner's notes on a canvas: a project's people see them, only this Mac's window changes them.
  WatchDesignStickies: project("design"),
  PutDesignSticky: HOST_ONLY,
  RemoveDesignSticky: HOST_ONLY,
  WatchDesignComments: HOST_ONLY,
  SetDesignFollower: HOST_ONLY,
  AddDesignComment: HOST_ONLY,
  ReplyDesignComment: HOST_ONLY,
  ResolveDesignComment: HOST_ONLY,
  SendDesignComment: HOST_ONLY,
  SendDesignRequest: HOST_ONLY,
  // device panel (Task 12): a session belongs to the chat that opened it, and so to its project
  ListDevices: filtered("devices"),
  OpenDevice: project("chat-key"),
  CancelDeviceOpen: project("chat-key"),
  TakeOverDevice: project("device-take-over"),
  CloseDevice: project("device-session"),
  DeviceInput: project("device-session"),
  // Task 5b: Aftermath's own simulators (create and delete change the host's devices): the owner's only
  ListSimulatorOptions: OWNER_REMOTE,
  CreateSimulator: OWNER_REMOTE,
  DeleteSimulator: OWNER_REMOTE,
  SetSimulatorLightweight: OWNER_REMOTE,
  // the host's sign-in
  AuthStart: HOST_ONLY,
  AuthCancel: HOST_ONLY,
  AuthState: HOST_ONLY,
  AuthAttempt: HOST_ONLY,
  GetSignInOptions: HOST_ONLY,
  SignOut: HOST_ONLY,
  ListPasskeys: HOST_ONLY,
  DeletePasskey: HOST_ONLY,
  // remote access management
  SetRemoteAccess: HOST_ONLY,
  WatchRemoteHost: HOST_ONLY,
  DismissRemoteNotice: HOST_ONLY,
  SetGrants: HOST_ONLY,
  // pairing: the host's window and decision, and the client's own side (this Mac only)
  OpenPairingWindow: HOST_ONLY,
  ClosePairingWindow: HOST_ONLY,
  DecidePairing: HOST_ONLY,
  WatchDiscoveredHosts: HOST_ONLY,
  WatchLocalNetwork: HOST_ONLY,
  StartPairing: HOST_ONLY,
  RejectCode: HOST_ONLY,
  ConfirmCode: HOST_ONLY,
  ListPairedHosts: HOST_ONLY,
  ForgetHost: HOST_ONLY,
  WatchRemoteLink: HOST_ONLY,
  // accounts, revocation, identity reset, the access log (Task 10)
  WatchRemoteAccounts: HOST_ONLY,
  RevokeDevice: HOST_ONLY,
  RevokeAccount: HOST_ONLY,
  ResetIdentity: HOST_ONLY,
  ListRemoteAudit: HOST_ONLY,
  // Tailscale: the owner's reach setting; any signed device may learn the host's tailnet routes.
  SetRemoteReach: HOST_ONLY,
  GetHostRoutes: OPEN,
  // iPhone spec §3: the contract version and host name, re-checked over the signed channel.
  GetHostInfo: OPEN,
  // Machines (Cloud 2): the owner's own list and connections (this Mac only); any signed device may read its health.
  WatchMachines: HOST_ONLY,
  DiagnoseMachine: HOST_ONLY,
  ConnectMachine: HOST_ONLY,
  WakeMachine: HOST_ONLY,
  SleepCloudHost: HOST_ONLY,
  CreateCloudHost: HOST_ONLY,
  RemoveCloudHost: HOST_ONLY,
  RemoveMachine: HOST_ONLY,
  GetCloudUsage: HOST_ONLY,
  GetCloudBilling: HOST_ONLY,
  BuyCloudPackage: HOST_ONLY,
  ChangeCloudPackage: HOST_ONLY,
  SetCloudLimit: HOST_ONLY,
  AddServer: HOST_ONLY,
  GetHostHealth: OPEN,
  // AFT-627: what a machine can run is open like its health; re-probing and the list stay this Mac's.
  GetHostCapabilities: OPEN,
  RefreshMachineCapabilities: HOST_ONLY,
  // AFT-627: which machines run a project's columns: readable with the project, set by the owner.
  GetProjectPlacement: project("project"),
  SetProjectPlacement: OWNER_REMOTE,
  SetColumnPlacement: OWNER_REMOTE,
  // AFT-629: a merge check placed on its own is the owner's like the column's; a runner runs a
  // check only for the owner's own devices (it runs the merged tree's code on this machine).
  SetMergeCheckPlacement: OWNER_REMOTE,
  RunMergeCheck: OWNER_REMOTE,
  // SSH hosts (AFT-525): this Mac's own SSH setup; only its own renderer lists or connects them.
  WatchSshHosts: HOST_ONLY,
  ConnectSshHost: HOST_ONLY,
  RemoveSshHost: HOST_ONLY,
  // Settings › Organization: this Mac's account at the Worker (its teams, invites, members).
  GetTeams: HOST_ONLY,
  CreateTeam: HOST_ONLY,
  ListTeamProjects: HOST_ONLY,
  InviteToTeam: HOST_ONLY,
  ResendTeamInvite: HOST_ONLY,
  WithdrawTeamInvite: HOST_ONLY,
  AnswerTeamInvite: HOST_ONLY,
  SetTeamMemberRole: HOST_ONLY,
  RemoveTeamMember: HOST_ONLY,
  SetTeamLogo: HOST_ONLY,
  CreateTeamInviteLink: HOST_ONLY,
  RevokeTeamInviteLink: HOST_ONLY,
  PreviewTeamInviteLink: HOST_ONLY,
  JoinTeamByLink: HOST_ONLY,
  // the caller's own account, the host directory picker
  WatchRemoteSelf: OPEN,
  ListHostDirectory: OWNER_REMOTE,
  FindRepos: OWNER_REMOTE,
  CloneRepo: HOST_ONLY,
  ListGithubRepos: HOST_ONLY,
  // Project environments (cloud spec UX 2): the owner's setup script, vars and secrets; never a grantee's.
  GetEnvironment: OWNER_REMOTE,
  SetEnvironment: OWNER_REMOTE,
  RunSetup: OWNER_REMOTE,
  // Agent account (Settings): the host owner's own key and CLI sign-in; never a grantee's.
  GetAgentCredential: OWNER_REMOTE,
  SetAgentApiKey: OWNER_REMOTE,
  ClearAgentApiKey: OWNER_REMOTE,
  SetAgentAuthMethod: OWNER_REMOTE,
  TestAgentApiKey: OWNER_REMOTE,
  CheckAgentSignIn: OWNER_REMOTE,
  OpenAgentSignInTerminal: OWNER_REMOTE,
  // Agent import: the owner's own terminal transcripts (every account's), never a grantee's.
  ListOutsideSessions: OWNER_REMOTE,
  PreviewOutsideSession: OWNER_REMOTE,
  ImportOutsideSession: OWNER_REMOTE,
  // Agent session search: the owner's own history (terminal and Codex transcripts), never a grantee's.
  SearchSessions: OWNER_REMOTE,
  RefreshSessionIndex: OWNER_REMOTE,
  GetSessionIndexStatus: OWNER_REMOTE,
  ClearSessionIndex: OWNER_REMOTE,
  // git panel: the owner's Source Control (reads show file contents; writes run the owner's git)
  ScmGetStatus: OWNER_REMOTE,
  ScmTargets: OWNER_REMOTE,
  ScmFileDiff: OWNER_REMOTE,
  ScmStage: OWNER_REMOTE,
  ScmUnstage: OWNER_REMOTE,
  ScmDiscard: OWNER_REMOTE,
  ScmCommit: OWNER_REMOTE,
  ScmUndoList: OWNER_REMOTE,
  ScmUndo: OWNER_REMOTE,
  ScmApplySelection: OWNER_REMOTE,
  ScmDraftMessage: OWNER_REMOTE,
  ScmPrList: OWNER_REMOTE,
  ScmPrView: OWNER_REMOTE,
  ScmPrFiles: OWNER_REMOTE,
  ScmPrMerge: OWNER_REMOTE,
  ScmPrCheckLog: OWNER_REMOTE,
  ScmPrRerun: OWNER_REMOTE,
  ScmPrStart: OWNER_REMOTE,
  ScmPrDraftText: OWNER_REMOTE,
  ScmPrCreate: OWNER_REMOTE,
  ScmIssueList: OWNER_REMOTE,
  ScmWorktreeList: OWNER_REMOTE,
  ScmBranchDetails: OWNER_REMOTE,
  ScmWorktreeSizes: OWNER_REMOTE,
  ScmWorktreePrune: OWNER_REMOTE,
  ScmWorktreeAdd: OWNER_REMOTE,
  ScmIssueAddToBoard: OWNER_REMOTE,
  ScmRevert: OWNER_REMOTE,
  ScmLog: OWNER_REMOTE,
  ScmCommitDetail: OWNER_REMOTE,
  ScmConflicts: OWNER_REMOTE,
  ScmConflictFile: OWNER_REMOTE,
  ScmResolve: OWNER_REMOTE,
  ScmBranches: OWNER_REMOTE,
  ScmSwitchBranch: OWNER_REMOTE,
  ScmPush: OWNER_REMOTE,
  ScmPull: OWNER_REMOTE,
  ScmFetch: OWNER_REMOTE,
  ScmPullRebase: OWNER_REMOTE,
  ScmFinishMerge: OWNER_REMOTE,
  ScmCancelMerge: OWNER_REMOTE,
  // Editor (side panel): the owner's files, as the git panel's.
  EditorTargets: OWNER_REMOTE,
  EditorListDir: OWNER_REMOTE,
  EditorGitStatus: OWNER_REMOTE,
  EditorListFiles: OWNER_REMOTE,
  EditorReadFile: OWNER_REMOTE,
  EditorReadBytes: OWNER_REMOTE,
  EditorDocInfo: OWNER_REMOTE,
  EditorWriteFile: OWNER_REMOTE,
  EditorCreate: OWNER_REMOTE,
  EditorRename: OWNER_REMOTE,
  EditorDelete: OWNER_REMOTE,
  EditorReveal: OWNER_REMOTE,
  EditorOpenExternal: OWNER_REMOTE,
  EditorSearch: OWNER_REMOTE,
  EditorWatch: OWNER_REMOTE,
  EditorInspectPaths: OWNER_REMOTE,
  EditorOpenPath: OWNER_REMOTE,
  EditorKnownCommands: OWNER_REMOTE,
  // Outside agents: this Mac's own window lets them in and says how far they go.
  WatchOutsideAgents: HOST_ONLY,
  AnswerOutsideRequest: HOST_ONLY,
  UpdateOutsideAgent: HOST_ONLY,
  DisconnectOutsideAgent: HOST_ONLY,
  // Scheduled tasks: only the owner authors or runs them (decisions 2026-12-06), never a grantee.
  ListScheduledTasks: OWNER_REMOTE,
  WatchScheduledTasks: OWNER_REMOTE,
  SaveScheduledTask: OWNER_REMOTE,
  DeleteScheduledTask: OWNER_REMOTE,
  SetScheduledTaskEnabled: OWNER_REMOTE,
  RunScheduledTaskNow: OWNER_REMOTE,
  CreateLoop: OWNER_REMOTE,
  ListScheduledTaskRuns: OWNER_REMOTE,
  FindReposIn: OWNER_REMOTE,
  CreateRepoProject: OWNER_REMOTE,
  ReadProjectRepos: OWNER_REMOTE,
  AddProjectRepo: OWNER_REMOTE,
  RemoveProjectRepo: OWNER_REMOTE,
  MoveProjectRepo: OWNER_REMOTE,
  SetRepoMerging: OWNER_REMOTE,
  AddThreadRepo: OWNER_REMOTE,
  PlanThreadPulls: OWNER_REMOTE,
  OpenThreadPulls: OWNER_REMOTE,
  MergeThreadPulls: OWNER_REMOTE,
  FixThreadPull: OWNER_REMOTE,
  PushThreadPull: OWNER_REMOTE,
  TakeBackThreadPull: OWNER_REMOTE,
  WatchArrivals: OWNER_REMOTE,
  AnswerArrivals: OWNER_REMOTE,
  ReadEventSources: OWNER_REMOTE,
  ConnectSlack: OWNER_REMOTE,
  MakeWebhook: OWNER_REMOTE,
  NewWebhookSecret: OWNER_REMOTE,
  DropWebhook: OWNER_REMOTE,
  ReadWebhookCall: OWNER_REMOTE,
  // Narrowed by its handler to the bots shared with the caller.
  WatchBots: OPEN,
  CreateBot: OWNER_REMOTE,
  SetBotWishes: OWNER_REMOTE,
  NameBot: OWNER_REMOTE,
  SetBotLook: OWNER_REMOTE,
  CheckBotGithub: OWNER_REMOTE,
  TellBot: OWNER_REMOTE,
  TryBot: OWNER_REMOTE,
  StartBot: OWNER_REMOTE,
  AnswerBotBacklog: OWNER_REMOTE,
  StartBotWork: OWNER_REMOTE,
  UpdateBot: OWNER_REMOTE,
  AddBotStart: OWNER_REMOTE,
  RemoveBotStart: OWNER_REMOTE,
  AddBotMemory: OWNER_REMOTE,
  RemoveBotMemory: OWNER_REMOTE,
  AnswerBotMemory: OWNER_REMOTE,
  ReadBotUsage: OWNER_REMOTE,
  ListBotPeople: OWNER_REMOTE,
  SetBotPerson: OWNER_REMOTE,
  WatchVaultKeys: OWNER_REMOTE,
  AddVaultKey: OWNER_REMOTE,
  ReplaceVaultKey: OWNER_REMOTE,
  RemoveVaultKey: OWNER_REMOTE,
  SetBotKey: OWNER_REMOTE,
  DropBotKeyWish: OWNER_REMOTE,
  DeleteBot: OWNER_REMOTE,
  // Thread move: started and watched on this machine only; the other machine talks to the move
  // routes on the LAN app (owner devices), never to these.
  MoveThreadTo: HOST_ONLY,
  BringThreadBack: HOST_ONLY,
  MessageMovedThread: HOST_ONLY,
  StopMovedThread: HOST_ONLY,
  TakeBackMovedMessage: HOST_ONLY,
  AnswerMovedThread: HOST_ONLY,
  WatchThreadMoves: HOST_ONLY,
  CancelThreadMove: HOST_ONLY,
  StartAgentSignIn: HOST_ONLY,
  GetAgentSignIn: HOST_ONLY,
  SendAgentSignInCode: HOST_ONLY,
  GetHostAgentSignIns: HOST_ONLY,
  GetHostGithub: HOST_ONLY,
  ConnectHostGithub: HOST_ONLY,
  DisconnectHostGithub: HOST_ONLY,
  // iPhone push (spec §6, §8): a device's own registration and switches; the APNs key is this Mac's.
  RegisterPush: OPEN,
  UnregisterPush: OPEN,
  SetPushPrefs: OPEN,
  SetLiveActivity: OPEN,
  ReadGlance: OPEN,
  GetPushPrefs: OPEN,
  SetApnsKey: HOST_ONLY,
  ClearApnsKey: HOST_ONLY,
  GetApnsStatus: HOST_ONLY,
  // Cloud 4c, guest links: the chat owner's (their own Macs); the guest pair is never a paired
  // device's: only a `Guest` caller (`guestMayCall`) reaches it, and the handler answers no other.
  CreateGuestLink: OWNER_REMOTE,
  ListGuestLinks: OWNER_REMOTE,
  RevokeGuestLink: OWNER_REMOTE,
  ListHeldGuestMessages: OWNER_REMOTE,
  SendGuestMessage: OWNER_REMOTE,
  DismissGuestMessage: OWNER_REMOTE,
  GuestReadChat: HOST_ONLY,
  GuestProposeMessage: HOST_ONLY,
};

/**
 * `open` tags that act on an upload by id: a non-owner may only touch its own account's uploads
 * (`NotFound` otherwise, like an id that does not exist).
 */
export const OWN_UPLOAD_TAGS: ReadonlySet<string> = new Set(["AppendAttachmentChunk", "CommitAttachment", "DiscardAttachment"]);

/**
 * The boot check: the served tags and the table must match exactly. `drop` (the dev-only
 * `AFTERMATH_TEST_DROP_ACCESS_TAG`) removes one entry first. Null when they match, else the
 * problem (`missing X, Y; extra Z`).
 */
export const accessTableProblem = (
  served: Iterable<string>,
  table: Readonly<Record<string, AccessClass>> = REMOTE_ACCESS,
  drop?: string,
): string | null => {
  const classed = new Set(Object.keys(table));
  if (drop !== undefined) classed.delete(drop);
  const servedSet = new Set(served);
  const missing = [...servedSet].filter((tag) => !classed.has(tag)).sort();
  const extra = [...classed].filter((tag) => !servedSet.has(tag)).sort();
  if (missing.length === 0 && extra.length === 0) return null;
  const parts = [];
  if (missing.length > 0) parts.push(`missing ${missing.join(", ")}`);
  if (extra.length > 0) parts.push(`extra ${extra.join(", ")}`);
  return parts.join("; ");
};
