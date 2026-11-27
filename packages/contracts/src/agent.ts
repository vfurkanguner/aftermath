import { Schema } from "effect";
import type { Effect, Stream } from "effect";
import type { AgentInfo } from "./domain.js";
import type { AgentEvent } from "./events.js";
import type { MediaKind, MediaMime } from "./media.js";
import type { UsageSnapshot } from "./usage-totals.js";

/** Domain adapter interface (spec §7.4). Browser-safe: only type imports plus Schema. */

export interface TurnAttachment {
  readonly id: string;
  readonly name: string;
  readonly mime: MediaMime;
  readonly kind: MediaKind;
  readonly size: number;
  /** Absolute path of the stored file in the attachments dir (server-side only). */
  readonly path: string;
}

export interface TurnInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<TurnAttachment>;
}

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

export interface TurnContext {
  readonly threadId: string;
  readonly turnId: string;
  readonly cwd: string;
  readonly model: string; // "default" → omit the SDK option
  readonly resumeSessionId: string | null;
  /** The last snapshot stored for this thread whose `sessionId` equals `resumeSessionId`, or null. */
  readonly usageBaseline: UsageSnapshot | null;
  readonly input: TurnInput;
  /** The server's ApprovalGate: decides by policy, prompts the owner when needed. */
  readonly approve: (ask: ToolAsk) => Effect.Effect<"allow" | "deny">;
  /** True when a write tool's target resolves outside cwd (symlinks resolved). */
  readonly isOutsideCwd: (toolName: string, input: unknown) => boolean;
}

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
  /**
   * Set when the turn failed because `resumeSessionId` names a session the agent no
   * longer has. The engine then clears the stored id and retries once, fresh.
   */
  resumeNotFound: Schema.optionalKey(Schema.Boolean),
}) {}

export interface AgentAdapter {
  readonly info: AgentInfo;
  /** Runs one turn. Must end after emitting turn-completed or turn-failed, or fail with AgentError. */
  readonly startTurn: (ctx: TurnContext) => Stream.Stream<AgentEvent, AgentError>;
  /** Stops the running turn of `threadId`, if any; the stream then ends promptly. */
  readonly interrupt: (threadId: string) => Effect.Effect<void>;
}
