import { Schema } from "effect";
import type { Effect, Stream } from "effect";
import type { AccountContext } from "./accounts.js";
import { AGENT_BOARD_SERVER_NAME, REVIEW_SERVER_NAME, REVIEW_TOOL_NAME } from "./board.js";
import { type AgentInfo, TURN_FAILURE_REASONS } from "./domain.js";
import type { AgentEvent, QuestionAnswers, SubagentSignal } from "./events.js";
import type { McpConnection } from "./mcp-apps.js";
import type { AttachmentKind } from "./media.js";
import type { UsageSnapshot } from "./usage-totals.js";

/** Domain adapter interface (spec §7.4). Browser-safe: type imports, Schema and plain constants only. */

/**
 * The tools that only read: never asked in ask mode, and the one exception to a non-owner's
 * always-ask turn (`TurnContext.forceAsk`). One list for the server's gate and the adapters' hooks
 * (Task 5b fix round 4; it was the gate's own).
 */
/** AFT-651: the in-process server every turn gets to page its chat's history, and its one tool. */
export const THREAD_TOOLS_SERVER = "aftermath-thread";
export const THREAD_READ_TOOL = "thread_read";

/** Non-invasive cross-provider consultation and peer-thread knowledge queries (`aftermath-consult`). */
export const CONSULT_SERVER_NAME = "aftermath-consult";
export const PEER_LIST_TOOL = "peer_list";
export const PEER_ASK_TOOL = "peer_ask";
export const AGENT_CONSULT_TOOL = "agent_consult";

export const READ_ONLY_TOOLS: ReadonlyArray<string> = [
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
  "TodoWrite",
  "Task",
  "Agent",
  // Phase 13 (agent card tools): the board's read-only listing; its create/move/update ask in ask mode.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_list_cards`,
  // "Needs you": one card's status, read-only.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_card_status`,
  // Goals: one goal's progress and children, read-only.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_goal_status`,
  // Metrics 1: the board's numbers, read-only (an owner chat's only).
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_metrics`,
  // Owner 2026-12-16 (AFT-524): the e2e test slots now, read-only.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_slots`,
  // Board Workflow v2.1: per-step CI timing & local repro commands, read-only.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_ci_timing`,
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_repro_check`,
  // Goals 3: the planning run's plan is only recorded (a draft, or applied as the owner's setting
  // says); an unattended planning run never stops to ask.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_propose_plan`,
  // Kanban agent pipeline: a review run's verdict only records it; a review never stops to ask.
  `mcp__${REVIEW_SERVER_NAME}__${REVIEW_TOOL_NAME}`,
  // AFT-651: the chat's own history, read-only.
  `mcp__${THREAD_TOOLS_SERVER}__${THREAD_READ_TOOL}`,
  // Cross-provider consultation discovery (pure read-only metadata, 0 LLM tokens).
  // `peer_ask` and `agent_consult` intentionally stay outside READ_ONLY_TOOLS so they run
  // automatically in auto mode and ask approval in ask mode.
  `mcp__${CONSULT_SERVER_NAME}__${PEER_LIST_TOOL}`,
  // The side panel: opening, closing and reading what it shows changes nothing of the owner's.
  "mcp__aftermath-panel__panel_open",
  "mcp__aftermath-panel__panel_close",
  "mcp__aftermath-panel__panel_close_tab",
  // What became of the owner's comment on a changed line: words under that line, nothing else.
  "mcp__aftermath-comments__comment_answer",
  "mcp__aftermath-notes__note_list",
  "mcp__aftermath-notes__note_read",
  "mcp__aftermath-artifacts__artifact_list",
  "mcp__aftermath-artifacts__artifact_read",
  "mcp__aftermath-artifacts__design_comments",
];

/**
 * What an approval asks the owner to allow (auto-mode approvals): `Bash` runs a command, a
 * `READ_ONLY_TOOLS` tool reads, anything else writes. The approval card's copy reads it.
 */
export const approvalAccess = (toolName: string): "read" | "write" | "run" =>
  toolName === "Bash" ? "run" : READ_ONLY_TOOLS.includes(toolName) ? "read" : "write";

export interface TurnAttachment {
  readonly id: string;
  readonly name: string;
  /** The sniffed type (a `MEDIA_TYPES` key for an image or video). */
  readonly mime: string;
  readonly kind: AttachmentKind;
  readonly size: number;
  /**
   * Absolute path of the stored file in the attachments dir (server-side only). The dir is
   * readable to sandboxed turns (`allowRead`), so a path is how a non-inlined file reaches the agent.
   */
  readonly path: string;
  /**
   * Judged at bind: a text file within the owner's inline cap, a PDF within the document limits
   * (`planAttachmentDelivery` decides from it); true for images, false for videos and other files.
   */
  readonly inline: boolean;
}

export interface TurnInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<TurnAttachment>;
}

/**
 * The gate's answer to an ask: allowed, denied, or (an `AskUserQuestion`) allowed with the owner's
 * answers, which the adapter hands the agent as the tool's input.
 */
export type ApproveOutcome =
  | "allow"
  | "deny"
  | { readonly answers: QuestionAnswers }
  /** Denied, with the owner's words for the agent (a plan sent back to be changed). */
  | { readonly denyMessage: string };

export interface ToolAsk {
  readonly toolCallId: string;
  readonly toolName: string;
  /** The same JSON type the `tool-call` / `approval-request` bodies carry. */
  readonly input: Schema.Json;
  /**
   * Set when the agent itself flagged a path outside its allowed directories
   * (e.g. a Bash redirect to `../x`). The gate treats such an ask as outside-cwd.
   */
  readonly blockedPath?: string;
}

/**
 * K-R13 hardening (security review M2) and C0 trust §2: the server env keys anything sandboxed
 * inherits. A sandboxed suite gets these and nothing else; a sandboxed agent's allowlist starts
 * from them. A login shell's tokens and cloud credentials never reach agent-written code that has
 * the network.
 */
export const SANDBOX_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "USER",
  "LOGNAME",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

/**
 * A sandboxed thread's filesystem policy: absolute paths only. The adapter maps it to its own
 * option. `denyRead` (C0 §2 "Reads"): credential locations a sandboxed command may not read;
 * `allowRead`: the parts of them it still must read (re-allowed inside `denyRead`).
 */
export interface SandboxPolicy {
  readonly allowWrite: ReadonlyArray<string>;
  readonly denyWrite: ReadonlyArray<string>;
  readonly denyRead: ReadonlyArray<string>;
  readonly allowRead: ReadonlyArray<string>;
  /**
   * The dirs a sandboxed command may bind and connect unix sockets under (macOS; each inside an
   * `allowWrite` entry): the worktree and the sandbox's own temp dir (`sandboxPolicyFor` says
   * why no more). Absent: none. Adapters whose sandbox cannot filter sockets by path ignore it.
   */
  readonly allowUnixSockets?: ReadonlyArray<string>;
  /**
   * The only internet hosts a sandboxed command may reach (the project's allowed hosts are on).
   * Absent: any (ruling R9-4). Set only for an adapter with `limitsHosts`. The suites and merge
   * checks Aftermath runs under the same policy ignore it.
   */
  readonly allowedHosts?: ReadonlyArray<string>;
}

/** How an adapter runs on an account (spec §10.6 ruling 14). */
export interface AccountRecipe {
  /** The env keys the agent child gets for `account` (e.g. `CLAUDE_CONFIG_DIR`). */
  env(account: AccountContext): Record<string, string>;
  /**
   * The argv (after the executable) of the agent's auth action; `null` when it has none.
   * `login-code`: a sign-in with no browser on this computer (a remote server): the CLI prints a
   * link and the owner pastes the code from the provider's page.
   */
  authArgv(action: "login" | "login-code" | "logout" | "status"): ReadonlyArray<string> | null;
  /** The setup entries of the agent's default home an account may share by symlink. */
  readonly sharedEntries: ReadonlyArray<string>;
}

export interface TurnContext {
  readonly threadId: string;
  readonly turnId: string;
  readonly cwd: string;
  readonly model: string; // "default" → omit the SDK option
  /** AFT-642: the reasoning effort; absent: the model's own default. */
  readonly effort?: string;
  /** The thread is in plan mode: the agent plans (no changes) until its plan is approved. */
  readonly planMode?: boolean;
  /** The thread's mode is "ask": the owner approves changes first. For an agent that never asks. */
  readonly askMode?: boolean;
  readonly resumeSessionId: string | null;
  /** The last snapshot stored for this thread whose `sessionId` equals `resumeSessionId`, or null. */
  readonly usageBaseline: UsageSnapshot | null;
  readonly input: TurnInput;
  /** The server's ApprovalGate: decides by policy, prompts the owner when needed. */
  readonly approve: (ask: ToolAsk) => Effect.Effect<ApproveOutcome>;
  /**
   * True when the call must reach `approve` (the PreToolUse hook forces `canUseTool`): a write
   * tool's target (symlinks resolved) is not inside the cwd. On an owner's turn, the project's
   * remembered folders (an in-memory copy that a removal drops at once) and, in Auto, the temp dirs and `extraWritePaths`
   * count as inside, while `.aftermath/` and other cards' worktrees never do. The gate decides
   * again on every ask; this only routes.
   */
  readonly isOutsideCwd: (toolName: string, input: unknown) => boolean;
  /**
   * Task 5b fix round 4 (R3-3, owner ruling 2026-12-01): a remote non-owner's turn. Every tool not
   * in `READ_ONLY_TOOLS` must reach `approve` (the gate asks), past any allow rule in the account's
   * or the project's settings: the adapter forces it (the Claude adapter: a catch-all PreToolUse
   * hook answering `ask`). Absent or false: the settings' own rules apply.
   */
  readonly forceAsk?: boolean;
  /**
   * A bot's turn: as with `forceAsk`, every tool not in `READ_ONLY_TOOLS` reaches `approve`, past any
   * allow rule in the settings. The gate decides alone: nothing is refused before it.
   */
  readonly gateAll?: boolean;
  /**
   * Device final wave I4: on a `forceAsk` turn, true when the gate's deny rules refuse this call
   * outright (project config, outside the turn's roots, a linked file, `.aftermath/`). The Claude
   * adapter's force-ask hook answers `deny` for it itself, so no other hook's `allow` can skip the
   * rule. Absent on every other turn.
   */
  readonly forceAskDenied?: (toolName: string, input: unknown) => boolean;
  /** The thread's account: the only credential source of the turn. */
  readonly account: AccountContext;
  /** `null`: the thread is unsandboxed (the adapter disables the sandbox explicitly). */
  readonly sandbox: SandboxPolicy | null;
  /**
   * Env every child the agent starts this turn gets, on top of the adapter's own (final review
   * I2): `E2E_TELEMETRY_ENV` on every turn, so e2e's telemetry is off for anything an agent runs
   * (a set-up turn's `e2e init` included). Values are non-secret flags.
   */
  readonly agentEnv: Readonly<Record<string, string>>;
  /**
   * C0 trust §2: present on a sandboxed card or review turn (and a remote non-owner's), whose
   * child env is then an allowlist (`SANDBOX_ENV_KEYS`, the owner's pass-through switches, the
   * proxy variables, the adapter's own) plus these names: the project's `agentEnvAllow` setting.
   * Absent: an owner chat, the denylist. `agentEnv` is applied after either way.
   */
  readonly agentEnvAllow?: ReadonlyArray<string>;
  /**
   * Project environments (cloud spec UX 2): the project's own vars and secrets, set explicitly by
   * the owner, so they reach the child past the allowlist or denylist (applied after the adapter's
   * filtered env, before `agentEnv`). Secret values: never log or persist this. The server already
   * refused names the adapter strips (credentials, routing, `AFTERMATH_*`) except
   * `ANTHROPIC_API_KEY` (BYOK); the adapter drops any such name again. Absent: none.
   */
  readonly projectEnv?: Readonly<Record<string, string>>;
  /**
   * The host's agent credential (Settings › Agent account): the owner's API key, or Bedrock /
   * Vertex credentials, as the provider's env variables, opened from the data-key-sealed store for
   * this turn only. Secret: never log or persist this. Applied after the adapter's filtered env and
   * before `projectEnv`. Absent: the host uses the CLI's own login.
   */
  readonly agentCredentialEnv?: Readonly<Record<string, string>>;
  /**
   * MCP servers for this turn only (a Test card's test-writing turn gets `e2e mcp`), by name;
   * absent on every other turn. Values are non-secret (an env flag, paths).
   */
  readonly turnMcpServers?: Readonly<Record<string, TurnMcpServer>>;
  /**
   * MCP servers (Settings, per project): the project's enabled Aftermath-managed servers, by name,
   * secret values filled in; on an owner chat's turn only. They win over the CLI's own config and
   * the shared servers of the same name; `turnMcpServers` win over them. Values may be secrets:
   * never logged, stored or echoed.
   */
  readonly projectMcpServers?: Readonly<Record<string, McpConnection>>;
  /**
   * In-process tool servers for this turn (phase 13: `aftermath-board`, the board's card tools),
   * built by the server for this turn alone; absent when the turn gets none. Their handlers
   * already know the calling thread and turn: no tool argument names the caller.
   */
  readonly turnToolServers?: ReadonlyArray<TurnToolServer>;
  /**
   * Kanban agent pipeline: text appended to the agent's own system prompt for this turn (a card
   * column's preset); absent on a turn that gets none. The user message is unchanged.
   */
  readonly systemPromptAppend?: string;
  /** Kanban agent pipeline: tools this turn may not use (a review run's write tools); absent: none. */
  readonly disallowedTools?: ReadonlyArray<string>;
  /**
   * A turn the agent started on its own (a background subagent's result arrived while no turn
   * ran, `AgentAdapter.pendingTurn`): the adapter sends no message and streams that work instead.
   * `input` is empty. Absent on every turn a message starts.
   */
  readonly unprompted?: boolean;
  /**
   * The turn lasts until its background subagents end (a board run's: a review whose verdict
   * waits on its reviewers, a test run, an implementation the card should not leave early). Its
   * own result does not end it while one runs; the agent's answers to their results stream in it,
   * under the same turn and run. Absent: the turn ends on its own result, and their results come
   * as an unprompted turn.
   */
  readonly holdForBackground?: boolean;
  /**
   * AFT-530: the owner wants a suggested next message after this turn (Settings › Chat, an
   * owner chat's turn). The adapter reports it through its background listener's `suggestion`
   * once the turn has ended, never holding the turn for it. Absent: none is asked for.
   */
  readonly suggestNext?: boolean;
  /**
   * C1 §8: a card's thread (its implementation, review or test turns). When such a turn fails or
   * is cut from outside, the adapter ends the agent's whole process tree (its Bash children and
   * background tasks), not only its own child. Absent: an owner chat.
   */
  readonly cardTurn?: boolean;
  /**
   * AFT-612: a board run's own setup (a card's implement, fix, review or test turn). Present: the
   * agent loads the project's settings, CLAUDE.md and skills and these plugin folders only (the
   * project's `boardPlugins` allowlist, resolved to absolute install paths; empty: none), never
   * the plugins, hooks, skills or CLAUDE.md of the owner's user config. Absent: an owner chat, with
   * the full setup.
   */
  readonly boardRunPlugins?: ReadonlyArray<string>;
  /**
   * AFT-612: with `boardRunPlugins`, what the board run keeps of the owner's user settings (the
   * model and its settings, thinking, effort, attribution, permission rules), given to the agent
   * as flag-level settings since the user source is not loaded. Non-secret: never `env`.
   */
  readonly boardRunSettings?: Readonly<Record<string, unknown>>;
  /**
   * Scheduled tasks: the most agent turns (model round-trips) this turn may take; an unattended
   * scheduled chat's task setting. Absent: no cap.
   */
  readonly maxTurns?: number;
  /**
   * A board run's time limit (the watchdog's total for its kind) and how long the turn has run so
   * far (the Mac's sleep left out, as the watchdog counts it). The adapter shows both to the agent
   * while it works, so it can pace itself. Absent: the turn has no limit.
   */
  readonly timeLimit?: { readonly limitMs: number; readonly elapsedMs: () => number };
}

/** AFT-571: a background shell's lifecycle (`AgentBackgroundListener.job`). */
export interface BackgroundShellSignal {
  readonly toolCallId: string;
  readonly taskId: string;
  readonly state: "running" | "done" | "failed";
  /** Where its output goes, once the agent said (its end frame). */
  readonly outputFile?: string;
}

/** What an adapter reports between turns (`AgentAdapter.onBackground`). */
export interface AgentBackgroundListener {
  /** A subagent's state changed while no turn of `threadId` was streaming. */
  readonly subagent: (threadId: string, signal: SubagentSignal) => void;
  /**
   * The agent of `threadId` started work of its own while no turn was streaming (a background
   * subagent finished, and the agent answers it). The engine starts an unprompted turn for it.
   */
  readonly turn: (threadId: string) => void;
  /**
   * AFT-571: a background shell (Claude's `Bash` with `run_in_background`) of `threadId` started or
   * ended, as the agent's task frames say. `toolCallId`: the `Bash` call that started it.
   */
  readonly job?: (threadId: string, signal: BackgroundShellSignal) => void;
  /**
   * AFT-571: the agent's session of `threadId` ended (its process is gone or going), so whatever
   * it ran in the background died with it. Called before the end signals of its subagents.
   */
  readonly sessionEnded?: (threadId: string) => void;
  /**
   * AFT-530 / AFT-541: the agent's suggested next message for the turn `turnId` of `threadId`,
   * after that turn ended (only for a turn with `suggestNext`). The raw text: the server cleans it.
   * `usage`: what a separate small-model call for it cost (Codex), stored with it in the chat's
   * usage; absent when the agent's SDK does not expose usage for the suggestion request (Claude's
   * `SDKPromptSuggestionMessage` carries no usage field, so its post-result suggestion call is not
   * reflected in the chat's usage).
   */
  readonly suggestion?: (
    threadId: string,
    turnId: string,
    text: string,
    usage?: Extract<AgentEvent, { readonly type: "usage" }>,
  ) => void;
}

/**
 * One argument of an in-process turn tool. `values`: the only values it takes. `type`: a string
 * (the default) or a number (phase 12: device coordinates); a handler still gets a number as a
 * string from a scripted turn, so it parses either.
 */
export interface TurnToolParam {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly values?: ReadonlyArray<string>;
  readonly type?: "string" | "number";
}

/** A picture a turn tool hands back with its text (phase 12: `device_screenshot`), base64. */
export interface TurnToolImage {
  readonly data: string;
  readonly mimeType: "image/png";
}

/**
 * What an in-process turn tool hands back to the agent (`isError`: a tool error, the text says
 * why). `image`: a picture after the text, as an MCP image block.
 */
export interface TurnToolResult {
  readonly text: string;
  readonly isError: boolean;
  readonly image?: TurnToolImage;
}

/** An in-process tool: string or number arguments; `call` never fails (a refusal is an `isError` result). */
export interface TurnTool {
  readonly name: string;
  readonly description: string;
  readonly params: ReadonlyArray<TurnToolParam>;
  readonly call: (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult>;
}

/** A named set of in-process tools (the agent sees them as `mcp__<name>__<tool>`). */
export interface TurnToolServer {
  readonly name: string;
  readonly tools: ReadonlyArray<TurnTool>;
}

/** A stdio MCP server one turn gets; started in the turn's cwd with the agent's env plus `env`. */
export interface TurnMcpServer {
  readonly type: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
  /**
   * Set when the turn failed because `resumeSessionId` names a session the agent no
   * longer has. The engine then clears the stored id and retries once, fresh.
   */
  resumeNotFound: Schema.optionalKey(Schema.Boolean),
  reason: Schema.optionalKey(Schema.Literals(TURN_FAILURE_REASONS)),
}) {}

/**
 * Git panel part 2 §S6: a one-shot text draft (the ✨ commit message). No tools, one turn, no
 * session kept, no setting sources; the account's own credentials as for a chat turn.
 */
export interface DraftTextRequest {
  readonly account: AccountContext;
  readonly system: string;
  readonly prompt: string;
  /** A model id or alias ("haiku"). */
  readonly model: string;
  /** As a turn's (`TurnContext`): the project's vars with its own key, and the host's agent credential. */
  readonly projectEnv?: Readonly<Record<string, string>>;
  readonly agentCredentialEnv?: Readonly<Record<string, string>>;
  /** Told what the call cost, when the agent says. */
  readonly onCost?: (usd: number) => void;
}

/** UI 3: one plan window from a usage check. `usedPct` 0 to 100. */
export interface PlanUsageWindow {
  readonly window: string;
  readonly usedPct: number | null;
  readonly resetsAt: string | null;
}

/**
 * UI 3: an account's plan limits, asked without a turn. `available` false: plan limits do not
 * apply to the login (an API key). `extraUsage` amounts in major units (dollars); null when the
 * check did not report it.
 */
export interface PlanUsageReport {
  readonly available: boolean;
  readonly windows: ReadonlyArray<PlanUsageWindow>;
  /**
   * True when the SDK returned `model_scoped` as an array (fresh response); false when `undefined`
   * (cached SDK response that omits model-scoped buckets, so existing `seven_day_model:*` rows must be kept).
   */
  readonly modelScopedKnown?: boolean;
  /** Who the check found signed in, where the agent's status command does not say (Codex). */
  readonly identity?: { readonly email: string | null; readonly plan: string | null };
  readonly extraUsage: {
    readonly enabled: boolean;
    readonly spent: number | null;
    readonly limit: number | null;
    readonly currency: string;
  } | null;
}

export interface AgentAdapter {
  readonly info: AgentInfo;
  /** UI 3: the account's plan limits without a turn. Absent: the agent cannot check. */
  readonly planUsage?: (account: AccountContext) => Effect.Effect<PlanUsageReport, AgentError>;
  /** Part 2 §S6: one-shot text with no tools. Absent: the agent cannot draft. */
  readonly draftText?: (req: DraftTextRequest) => Effect.Effect<string, AgentError>;
  /** Runs one turn. Must end after emitting turn-completed or turn-failed, or fail with AgentError. */
  readonly startTurn: (ctx: TurnContext) => Stream.Stream<AgentEvent, AgentError>;
  /** Stops the running turn of `threadId`, if any; the stream then ends promptly. */
  readonly interrupt: (threadId: string) => Effect.Effect<void>;
  /**
   * True for an agent that runs a turn no owner watches only sandboxed (its own rules come before
   * the approval gate): the threads the board starts for it always begin sandboxed.
   */
  readonly unwatchedNeedsSandbox?: boolean;
  /**
   * The agent's sandbox can hold commands to `SandboxPolicy.allowedHosts`, refusing any other host
   * without an ask, and the adapter reports the refusals it hears of (`NetworkBlockedSignal`; Codex
   * names the host from 0.150, and stops the whole command). Absent: a
   * project's allowed hosts do nothing for this agent.
   */
  readonly limitsHosts?: boolean;
  /**
   * The agent's models come from its CLI, so `info.models` may not list one yet (a turn right after
   * a restart). The adapter then gets the chat's effort as stored and drops what the model does not take.
   */
  readonly checksEffort?: boolean;
  /** How this agent runs on an account. */
  readonly accountRecipe: AccountRecipe;
  /**
   * Agents whose work outlives a turn (Claude's background subagents): the engine registers its
   * listener once. Absent: the agent does nothing between turns.
   */
  readonly onBackground?: (listener: AgentBackgroundListener) => void;
  /** True when the agent of `threadId` has work of its own waiting for an unprompted turn. */
  readonly pendingTurn?: (threadId: string) => boolean;
  /**
   * AFT-603: true while the open session of `threadId` still runs background work (subagents,
   * background shells): closing it would cut that work.
   */
  readonly backgroundRunning?: (threadId: string) => boolean;
  /**
   * AFT-603: drops the work waiting for an unprompted turn of `threadId` (the rest of that answer
   * included) without ending the session or its running background work.
   */
  readonly dropPendingTurn?: (threadId: string) => void;
  /**
   * Stops one background subagent of `threadId` (its `SubagentSignal.taskId`); its end signal
   * follows. A no-op when the thread's agent has no such task running.
   */
  readonly stopSubagent?: (threadId: string, taskId: string) => Effect.Effect<void>;
  /**
   * Ends whatever the agent keeps running for `threadId` between turns (its process, and its
   * background subagents with it): the thread is deleted or moves to another account.
   */
  readonly closeThread?: (threadId: string) => void;
  /** Ends any warm sessions currently running under `accountId` (e.g. after in-place login/logout/remove). */
  readonly closeAccount?: (accountId: string) => void;
  /** Ends everything the agent keeps running between turns, for every thread (server shutdown). */
  readonly closeAll?: () => void;
  /** Reads `account`'s model list from the agent's CLI now, without a turn. A failed read keeps the list. */
  readonly refreshModels?: (account: AccountContext) => Promise<void>;
  /** True while a turn (or a check without one) uses the agent's CLI, so it must not be replaced on disk. */
  readonly cliBusy?: () => boolean;
  /** The CLI on disk was replaced: each thread's next turn starts a fresh child, on the new one. */
  readonly cliReplaced?: () => void;
}
