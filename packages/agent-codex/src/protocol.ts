/*
 * The subset of the `codex app-server` protocol (v2, JSON-RPC 2.0 over stdio, one JSON object per
 * line) this adapter speaks, as narrow types over the generated schema:
 * `src/_generated/app-server.schema.json` comes from `codex app-server generate-json-schema
 * --experimental` (`scripts/generate-schema.mjs`), and `protocol.test.ts` checks every method name,
 * request field and read field below against it, so a Codex that renames one fails a unit test.
 * Every field the adapter reads is optional or checked at runtime, so a newer server that adds
 * fields never breaks the mapping.
 */

/** The `initialize` request's client info; the name is what OpenAI attributes the traffic to. */
export interface ClientInfo {
  readonly name: string;
  readonly title: string;
  readonly version: string;
}

export const CLIENT_NAME = "aftermath";
export const CLIENT_TITLE = "Aftermath";

export type ApprovalPolicy = "untrusted" | "on-failure" | "on-request" | "never";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type SandboxPolicy =
  | { readonly type: "readOnly" }
  | { readonly type: "dangerFullAccess" }
  | {
      readonly type: "workspaceWrite";
      readonly writableRoots: ReadonlyArray<string>;
      readonly networkAccess: boolean;
    };

export interface ThreadStartParams {
  readonly model?: string;
  readonly cwd: string;
  readonly approvalPolicy: ApprovalPolicy;
  /** The older sandbox setting; absent when a permission profile (in `config`) applies. */
  readonly sandbox?: SandboxMode;
  /** The thread's named permission profile (experimental API); never with `sandbox`. */
  readonly permissions?: string;
  readonly developerInstructions?: string;
  /** `config.toml` overrides as a JSON object (e.g. `mcp_servers`). */
  readonly config?: Readonly<Record<string, unknown>>;
  /** A thread Codex never saves (AFT-530: the suggested next message's one-off call). */
  readonly ephemeral?: boolean;
}

export interface ThreadResumeParams extends ThreadStartParams {
  readonly threadId: string;
}

export interface ThreadInfo {
  readonly id: string;
}

export interface ThreadStartResult {
  readonly thread: ThreadInfo;
  readonly model?: string;
  /** The profile that produced the thread's permissions (experimental); null under legacy modes. */
  readonly activePermissionProfile?: { readonly id: string; readonly extends?: string | null } | null;
}

export type UserInput =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "localImage"; readonly path: string };

export interface TurnStartParams {
  readonly threadId: string;
  readonly input: ReadonlyArray<UserInput>;
  readonly cwd: string;
  readonly approvalPolicy: ApprovalPolicy;
  /** Absent when the thread's permission profile applies. */
  readonly sandboxPolicy?: SandboxPolicy;
  readonly model?: string;
  /** AFT-642: the reasoning effort for this turn (and, in Codex, the ones after it). */
  readonly effort?: string;
}

export type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

export interface TurnInfo {
  readonly id: string;
  readonly status?: TurnStatus;
  readonly error?: { readonly message?: string; readonly codexErrorInfo?: unknown } | null;
}

export interface ModelInfo {
  readonly id: string;
  readonly model?: string;
  readonly displayName?: string;
  readonly isDefault?: boolean;
  readonly hidden?: boolean;
  /** AFT-642: the reasoning efforts the model takes, and the one it uses unasked. */
  readonly supportedReasoningEfforts?: ReadonlyArray<{ readonly reasoningEffort: string; readonly description?: string }>;
  readonly defaultReasoningEffort?: string | null;
}

export interface ModelListResult {
  readonly data: ReadonlyArray<ModelInfo>;
  readonly nextCursor?: string | null;
}

export interface RateLimitWindow {
  readonly usedPercent?: number;
  readonly windowDurationMins?: number | null;
  /** Unix seconds. */
  readonly resetsAt?: number | null;
}

export interface RateLimitSnapshot {
  readonly primary?: RateLimitWindow | null;
  readonly secondary?: RateLimitWindow | null;
}

/** `account/read`: `null` when no login. */
export type CodexAccount =
  | { readonly type: "apiKey" }
  | { readonly type: "chatgpt"; readonly email?: string; readonly planType?: string }
  | null;

export interface TokenUsageBreakdown {
  readonly totalTokens?: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
}

/** The items a turn streams (`item/started`, `item/completed`). Unknown types are ignored. */
export type ThreadItem =
  | { readonly type: "userMessage"; readonly id: string }
  | { readonly type: "agentMessage"; readonly id: string; readonly text?: string }
  | { readonly type: "reasoning"; readonly id: string; readonly summary?: ReadonlyArray<string> }
  | {
      readonly type: "commandExecution";
      readonly id: string;
      readonly command?: string;
      readonly cwd?: string;
      readonly status?: string;
      readonly aggregatedOutput?: string | null;
      readonly exitCode?: number | null;
    }
  | {
      readonly type: "fileChange";
      readonly id: string;
      readonly changes?: ReadonlyArray<{ readonly path: string; readonly kind?: unknown; readonly diff?: string }>;
      readonly status?: string;
    }
  | {
      readonly type: "mcpToolCall";
      readonly id: string;
      readonly server?: string;
      readonly tool?: string;
      readonly arguments?: unknown;
      readonly status?: string;
      readonly result?: { readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }> } | null;
      readonly error?: { readonly message?: string } | null;
    }
  | { readonly type: "webSearch"; readonly id: string; readonly query?: string }
  | { readonly type: string; readonly id: string };

/** Server → client requests that need an answer (approvals). */
export const COMMAND_APPROVAL = "item/commandExecution/requestApproval";
export const FILE_CHANGE_APPROVAL = "item/fileChange/requestApproval";

export interface CommandApprovalParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly reason?: string | null;
}

export interface FileChangeApprovalParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly reason?: string | null;
  readonly grantRoot?: string | null;
}

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
