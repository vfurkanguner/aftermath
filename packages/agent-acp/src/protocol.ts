/*
 * The Agent Client Protocol (https://agentclientprotocol.com), protocol version 1: the part an
 * Aftermath client speaks. Shapes follow the spec's schema; every field an agent may leave out is
 * optional here, and readers check what they get (an agent is another program: nothing it sends
 * is trusted to match).
 */

export const ACP_PROTOCOL_VERSION = 1;

/** JSON-RPC error code an ACP agent answers when the session needs a sign-in first. */
export const AUTH_REQUIRED_CODE = -32000;

export const METHODS = {
  initialize: "initialize",
  authenticate: "authenticate",
  newSession: "session/new",
  loadSession: "session/load",
  prompt: "session/prompt",
  cancel: "session/cancel",
  setMode: "session/set_mode",
  setConfigOption: "session/set_config_option",
  setModel: "session/set_model",
  /** Agent → client notification. */
  update: "session/update",
  /** Agent → client request. */
  requestPermission: "session/request_permission",
} as const;

export interface Implementation {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
}

export interface ClientCapabilities {
  readonly fs: { readonly readTextFile: boolean; readonly writeTextFile: boolean };
  readonly terminal: boolean;
}

export interface InitializeParams {
  readonly protocolVersion: number;
  readonly clientCapabilities: ClientCapabilities;
  readonly clientInfo?: Implementation;
}

export interface AuthMethod {
  readonly id: string;
  readonly name?: string;
  readonly description?: string | null;
}

export interface AgentCapabilities {
  readonly loadSession?: boolean;
  readonly promptCapabilities?: { readonly image?: boolean; readonly audio?: boolean; readonly embeddedContext?: boolean };
  readonly mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean };
}

export interface InitializeResult {
  readonly protocolVersion?: number;
  readonly agentCapabilities?: AgentCapabilities;
  readonly authMethods?: ReadonlyArray<AuthMethod>;
  readonly agentInfo?: Implementation;
  /** Extensions; `modelState` is Grok's: its models, listed before a session opens. */
  readonly _meta?: { readonly modelState?: SessionModelState } | null;
}

export interface EnvVariable {
  readonly name: string;
  readonly value: string;
}

export interface HttpHeader {
  readonly name: string;
  readonly value: string;
}

export type McpServer =
  | { readonly name: string; readonly command: string; readonly args: ReadonlyArray<string>; readonly env: ReadonlyArray<EnvVariable> }
  | { readonly type: "http"; readonly name: string; readonly url: string; readonly headers: ReadonlyArray<HttpHeader> };

export interface SessionMode {
  readonly id: string;
  readonly name?: string;
}

export interface SessionModeState {
  readonly currentModeId?: string;
  readonly availableModes?: ReadonlyArray<SessionMode>;
}

export interface ModelInfo {
  readonly modelId: string;
  readonly name?: string;
}

export interface SessionModelState {
  readonly currentModelId?: string;
  readonly availableModels?: ReadonlyArray<ModelInfo>;
}

export interface ConfigOptionValue {
  readonly value: string;
  readonly name?: string;
}

/** A session option the agent offers as a picker (`model`, `mode`, `thought_level`, …). */
export interface ConfigOption {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
  readonly currentValue?: string;
  /** Flat, or grouped (by provider, say). */
  readonly options?: ReadonlyArray<ConfigOptionValue | { readonly group: string; readonly name?: string; readonly options: ReadonlyArray<ConfigOptionValue> }>;
}

export interface NewSessionResult {
  readonly sessionId: string;
  readonly modes?: SessionModeState | null;
  readonly models?: SessionModelState | null;
  readonly configOptions?: ReadonlyArray<ConfigOption> | null;
}

export type LoadSessionResult = Omit<NewSessionResult, "sessionId">;

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string; readonly uri?: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string; readonly mimeType?: string; readonly size?: number };

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface PromptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly totalTokens?: number;
}

export interface PromptResult {
  readonly stopReason?: StopReason | string;
  readonly usage?: PromptUsage | null;
}

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export interface ToolCallLocation {
  readonly path: string;
  readonly line?: number | null;
}

/** A tool call as `tool_call`, `tool_call_update` and a permission request carry it (all optional). */
export interface ToolCallFields {
  readonly toolCallId?: string;
  readonly title?: string | null;
  readonly kind?: ToolKind | string | null;
  readonly status?: ToolCallStatus | string | null;
  readonly content?: ReadonlyArray<unknown> | null;
  readonly locations?: ReadonlyArray<ToolCallLocation> | null;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind: PermissionOptionKind | string;
}

export interface RequestPermissionParams {
  readonly sessionId: string;
  readonly toolCall: ToolCallFields;
  readonly options: ReadonlyArray<PermissionOption>;
}

export type RequestPermissionOutcome = { readonly outcome: "cancelled" } | { readonly outcome: "selected"; readonly optionId: string };

export interface RequestPermissionResult {
  readonly outcome: RequestPermissionOutcome;
}
