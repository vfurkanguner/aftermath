import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * MCP servers, per project (decisions 2026-12-06 §MCP Apps, last bullet; research
 * 2026-12-06-browser-html-mcp-apps §4.4). Settings › MCP servers lists the servers the agent's CLI
 * already reads (the user's `~/.claude.json` project entry, the repo's `.mcp.json`, the user's
 * global list) read-only, and the servers Aftermath manages for the project: rows in the database
 * without secret values; a value marked secret lives in the macOS Keychain (the desktop main, over
 * the shell port) and never in the database, a log line or an RPC answer. Enabled managed servers
 * join the owner's chats' turns in that project (precedence: the turn's own > Aftermath's > the
 * CLI's own config). "Share with repo" writes one entry to `.mcp.json` with `${NAME}` placeholders
 * for its secrets, on the owner's click only, after a dialog showing exactly what is written.
 */

export const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;
export const McpTransport = Schema.Literals(MCP_TRANSPORTS);
export type McpTransport = typeof McpTransport.Type;

/** Where a configured (not managed) server comes from, in the CLI's precedence. */
export const MCP_CONFIG_SOURCES = ["user-project", "repo", "user"] as const;
export const McpConfigSource = Schema.Literals(MCP_CONFIG_SOURCES);
export type McpConfigSource = typeof McpConfigSource.Type;

/** A server name the CLI and `mcp__<name>__<tool>` both accept. */
export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** An env key or header name. */
export const MCP_PAIR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
export const MCP_VALUE_MAX = 4096;
export const MCP_ARGS_MAX = 64;
export const MCP_PAIRS_MAX = 64;
/** Names Aftermath's own servers use (`aftermath-board`, `aftermath-device`, …, a test turn's `e2e`): never a managed server's. */
export const isReservedMcpName = (name: string): boolean => name.startsWith("aftermath-") || name === "e2e";

/** One env var or header as Settings sends it. A secret without `value` keeps its stored value. */
export const McpPairInput = Schema.Struct({
  key: Schema.String,
  secret: Schema.Boolean,
  value: Schema.optionalKey(Schema.String),
});
export type McpPairInput = typeof McpPairInput.Type;

/** One env var or header as Settings is told it: a secret's value never leaves the server. */
export const McpPair = Schema.Struct({
  key: Schema.String,
  secret: Schema.Boolean,
  /** A plain value; absent on a secret. */
  value: Schema.optionalKey(Schema.String),
  /** A secret: whether a value is stored for it. Always true for a plain value. */
  set: Schema.Boolean,
});
export type McpPair = typeof McpPair.Type;

export const ManagedMcpServerInput = Schema.Struct({
  name: Schema.String,
  transport: McpTransport,
  /** stdio only. */
  command: Schema.String,
  args: Schema.Array(Schema.String),
  /** http / sse only. */
  url: Schema.String,
  env: Schema.Array(McpPairInput),
  headers: Schema.Array(McpPairInput),
});
export type ManagedMcpServerInput = typeof ManagedMcpServerInput.Type;

/** What a chat that ran saw of a server: the CLI's status, and its tools that have a view. */
const Seen = {
  /** The CLI's last reported status in this project (`connected`, `failed`, `needs-auth`, `pending`); absent until a chat ran. */
  status: Schema.optionalKey(Schema.String),
  /** Tools of this server whose calls rendered a view in this project's chats. */
  viewTools: Schema.Array(Schema.String),
};

export const ManagedMcpServer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  transport: McpTransport,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  url: Schema.String,
  env: Schema.Array(McpPair),
  headers: Schema.Array(McpPair),
  enabled: Schema.Boolean,
  /** The repo's `.mcp.json` has an entry of this name. */
  inRepo: Schema.Boolean,
  ...Seen,
});
export type ManagedMcpServer = typeof ManagedMcpServer.Type;

export const ConfiguredMcpServer = Schema.Struct({
  name: Schema.String,
  source: McpConfigSource,
  /** `other`: a kind Aftermath does not dial (claude.ai, sdk). */
  transport: Schema.Literals([...MCP_TRANSPORTS, "other"]),
  /** An enabled Aftermath server of the same name takes its place on owner chats' turns. */
  overridden: Schema.Boolean,
  ...Seen,
});
export type ConfiguredMcpServer = typeof ConfiguredMcpServer.Type;

export const McpServersList = Schema.Struct({
  configured: Schema.Array(ConfiguredMcpServer),
  managed: Schema.Array(ManagedMcpServer),
  /** False without the desktop's Keychain (the standalone server): secrets last until it stops. */
  secretsKept: Schema.Boolean,
});
export type McpServersList = typeof McpServersList.Type;

/** What "Share with repo" would write: the whole new `.mcp.json`, shown before the owner confirms. */
export const McpShareProposal = Schema.Struct({
  /** Project-relative: always `.mcp.json`. */
  path: Schema.String,
  content: Schema.String,
  /** The `${NAME}` placeholders written for its secrets (each teammate sets them in their env). */
  placeholders: Schema.Array(Schema.String),
  /** The file already had an entry of this name (it is replaced). */
  replaces: Schema.Boolean,
});
export type McpShareProposal = typeof McpShareProposal.Type;

export class McpServerInvalid extends Schema.TaggedError<McpServerInvalid>()("McpServerInvalid", {
  message: Schema.String,
}) {}

/** The share could not be written: `.mcp.json` is not JSON, changed since the preview, or the write failed. */
export class McpShareFailed extends Schema.TaggedError<McpShareFailed>()("McpShareFailed", {
  message: Schema.String,
}) {}

const Ref = { projectId: Schema.String, id: Schema.String };

export const McpServerRpcs = RpcGroup.make(
  Rpc.make("ListMcpServers", { payload: { projectId: Schema.String }, success: McpServersList, error: Schema.Union([NotFound, DbError]) }),
  /** Adds (no `id`) or edits a managed server. */
  Rpc.make("SaveMcpServer", {
    payload: { projectId: Schema.String, id: Schema.optionalKey(Schema.String), server: ManagedMcpServerInput },
    success: ManagedMcpServer,
    error: Schema.Union([McpServerInvalid, NotFound, DbError]),
  }),
  Rpc.make("SetMcpServerEnabled", { payload: { ...Ref, enabled: Schema.Boolean }, error: Schema.Union([NotFound, DbError]) }),
  Rpc.make("RemoveMcpServer", { payload: Ref, error: Schema.Union([NotFound, DbError]) }),
  Rpc.make("PreviewMcpShare", { payload: Ref, success: McpShareProposal, error: Schema.Union([McpShareFailed, NotFound, DbError]) }),
  /** Writes exactly the previewed `content`; refused when the file would now come out different. */
  Rpc.make("ShareMcpServer", {
    payload: { ...Ref, content: Schema.String },
    error: Schema.Union([McpShareFailed, NotFound, DbError]),
  }),
);

// ---------------------------------------------------------------- pure helpers

/** `${NAME}` for a secret's key: an env key as it is, a header name upper-cased with `_` for the rest. */
export const placeholderName = (kind: "env" | "header", key: string): string =>
  kind === "env" ? key : key.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

/** The first problem with an input, or null. Pure: the server re-checks name clashes itself. */
export const mcpInputProblem = (input: ManagedMcpServerInput): string | null => {
  if (!MCP_SERVER_NAME_RE.test(input.name)) return "A name is 1 to 64 letters, digits, - or _.";
  if (isReservedMcpName(input.name)) return `${input.name} is a name Aftermath uses itself.`;
  if (input.transport === "stdio") {
    if (input.command.trim() === "") return "A command is needed.";
    if (input.args.length > MCP_ARGS_MAX) return `At most ${MCP_ARGS_MAX} arguments.`;
  } else {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return "The URL is not valid.";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "The URL must be http or https.";
  }
  for (const [kind, pairs] of [
    ["env", input.env],
    ["header", input.headers],
  ] as const) {
    if (pairs.length > MCP_PAIRS_MAX) return `At most ${MCP_PAIRS_MAX} ${kind === "env" ? "env vars" : "headers"}.`;
    const seen = new Set<string>();
    for (const p of pairs) {
      if (!MCP_PAIR_KEY_RE.test(p.key)) return `"${p.key.slice(0, 40)}" is not a valid ${kind === "env" ? "env var" : "header"} name.`;
      if (seen.has(p.key)) return `${p.key} is listed twice.`;
      seen.add(p.key);
      if (!p.secret && p.value === undefined) return `${p.key} needs a value.`;
      // An empty secret would overwrite the Keychain value (or store one) with "": leave the value
      // out to keep a stored one.
      if (p.secret && p.value === "") return `${p.key} needs a value.`;
    }
  }
  const tooLong = [input.command, input.url, ...input.args, ...[...input.env, ...input.headers].map((p) => p.value ?? "")].some(
    (v) => v.length > MCP_VALUE_MAX,
  );
  return tooLong ? `A value is longer than ${MCP_VALUE_MAX} characters.` : null;
};

/**
 * The `.mcp.json` entry for a managed server: plain values as they are, each secret as its
 * `${NAME}` placeholder. Key order is fixed so a preview and the write agree.
 */
export const shareEntry = (server: Pick<ManagedMcpServer, "transport" | "command" | "args" | "url" | "env" | "headers">) => {
  const placeholders: string[] = [];
  const pairs = (kind: "env" | "header", list: ReadonlyArray<McpPair>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const p of list) {
      if (p.secret) {
        const name = placeholderName(kind, p.key);
        placeholders.push(name);
        out[p.key] = `\${${name}}`;
      } else out[p.key] = p.value ?? "";
    }
    return out;
  };
  const entry: Record<string, unknown> =
    server.transport === "stdio"
      ? { command: server.command, args: [...server.args], ...(server.env.length === 0 ? {} : { env: pairs("env", server.env) }) }
      : { type: server.transport, url: server.url, ...(server.headers.length === 0 ? {} : { headers: pairs("header", server.headers) }) };
  return { entry, placeholders };
};
