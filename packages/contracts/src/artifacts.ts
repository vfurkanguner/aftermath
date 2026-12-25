import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId } from "./domain.js";
import { HtmlRenderGrant } from "./browser.js";

/*
 * Artifacts: what an agent makes for the owner to look at, kept in Aftermath's data folder (never in
 * the repo), one numbered version per publish. A `page` is one HTML page with its own files. Any
 * agent makes them, through the in-process tool server `aftermath-artifacts`. They are shown in the
 * side panel, in a frame that reaches no network. Browser-safe: Schema and RPC definitions only.
 */

export const ARTIFACT_KINDS = ["page"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Longest title and version note, in characters (the server trims and cuts a longer one). */
export const ARTIFACT_TITLE_MAX = 120;
export const ARTIFACT_NOTE_MAX = 200;
/** The most one version holds: its files, and their bytes in all. */
export const ARTIFACT_MAX_FILES = 200;
export const ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
/** The page a version opens on. */
export const ARTIFACT_ENTRY = "index.html";

export const Artifact = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /** The chat that made it; `null` once that chat is deleted. */
  threadId: Schema.NullOr(Schema.String),
  kind: Schema.Literals(ARTIFACT_KINDS),
  title: Schema.String,
  /** The agent that published the newest version. */
  agent: AgentId,
  /** The newest version's number (the first is 1). */
  version: Schema.Number,
  createdMs: Schema.Number,
  updatedMs: Schema.Number,
});
export type Artifact = typeof Artifact.Type;

export const ArtifactVersion = Schema.Struct({
  version: Schema.Number,
  /** What changed, in the agent's words; empty when it gave none. */
  note: Schema.String,
  agent: AgentId,
  createdMs: Schema.Number,
});
export type ArtifactVersion = typeof ArtifactVersion.Type;

export const ArtifactDetail = Schema.Struct({
  artifact: Artifact,
  /** Newest first. */
  versions: Schema.Array(ArtifactVersion),
});
export type ArtifactDetail = typeof ArtifactDetail.Type;

export const ARTIFACT_FAILURE_REASONS = ["db", "not-found", "storage"] as const;
export type ArtifactFailureReason = (typeof ARTIFACT_FAILURE_REASONS)[number];

export class ArtifactFailed extends Schema.TaggedError<ArtifactFailed>()("ArtifactFailed", {
  reason: Schema.Literals(ARTIFACT_FAILURE_REASONS),
}) {}

export const ArtifactRpcs = RpcGroup.make(
  /** A project's artifacts, the most recently published first. */
  Rpc.make("ListArtifacts", {
    payload: { projectId: Schema.String },
    success: Schema.Array(Artifact),
    error: ArtifactFailed,
  }),
  /** One artifact and its versions. */
  Rpc.make("GetArtifact", {
    payload: { id: Schema.String },
    success: ArtifactDetail,
    error: ArtifactFailed,
  }),
  /** A capability for one version's files, for a sandboxed frame that reaches no network. */
  Rpc.make("GrantArtifact", {
    payload: { id: Schema.String, version: Schema.Number },
    success: HtmlRenderGrant,
    error: ArtifactFailed,
  }),
);

// ------------------------------------------------------------ the agents' tools

export const ARTIFACTS_SERVER_NAME = "aftermath-artifacts";
export const ARTIFACT_TOOL_NAMES = ["artifact_publish", "artifact_list", "artifact_read", "artifact_rename", "artifact_restore", "artifact_delete"] as const;
export const ARTIFACT_PUBLISH_TOOL = `mcp__${ARTIFACTS_SERVER_NAME}__artifact_publish`;
/** Publishes an old version again, as the newest. */
export const ARTIFACT_RESTORE_TOOL = `mcp__${ARTIFACTS_SERVER_NAME}__artifact_restore`;

export interface ArtifactRef {
  readonly id: string;
  readonly version: number;
}

/** How an `artifact_publish` result names what it made, for the chat and the side panel: `[artifact:<id>@<version>]`. */
export const artifactMarker = (ref: ArtifactRef): string => `[artifact:${ref.id}@${ref.version}]`;
/** The artifact and version an `artifact_publish` result names (it starts with the marker), or null. */
export const artifactOfToolResult = (text: string): ArtifactRef | null => {
  const m = /^\s*\[artifact:([A-Za-z0-9-]{1,64})@(\d{1,6})\]/.exec(text);
  return m === null ? null : { id: m[1]!, version: Number(m[2]) };
};

/**
 * The artifact a finished tool call published, or null. An ACP agent (Muse) does not say which tool
 * it called (its call shows as `Tool`), so a call with no `mcp__` name is known by its result; one
 * that names another tool never counts, whatever its text says.
 */
export const artifactOfToolCall = (name: string, output: string | null, isError: boolean): ArtifactRef | null =>
  output === null || isError || (name !== ARTIFACT_PUBLISH_TOOL && name !== ARTIFACT_RESTORE_TOOL && name.startsWith("mcp__")) ? null : artifactOfToolResult(unwrapped(output));

/** A result an agent passes on as its MCP JSON (`{"content":[{"type":"text","text":…}]}`), as its text. */
const unwrapped = (output: string): string => {
  if (!/^\s*[[{]"/.test(output)) return output;
  const at = output.indexOf('"[artifact:');
  return at < 0 || at > 200 ? output : output.slice(at + 1);
};
