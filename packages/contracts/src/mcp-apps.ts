import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * MCP Apps (SEP-1865, stable spec 2026-01-26; spec 2026-12-07-mcp-apps-design). Browser-safe:
 * Schema and RPC definitions, wire constants and pure helpers only.
 *
 * A tool whose `_meta.ui.resourceUri` names a `ui://` resource has a view: the adapter reads that
 * resource while the tool runs and hands it to the server (`McpAppViewSignal`); the chat renders it in
 * a sandboxed frame (`FRAME_PATH/<cap>/view.html`) and speaks the host side of the view's JSON-RPC.
 */

/** The UI resource's MIME type (spec: MUST). */
export const MCP_APP_MIME = "text/html;profile=mcp-app";
/** The `ui/initialize` protocol version this host speaks. */
export const MCP_APP_PROTOCOL = "2026-01-26";
/** The extension id a client advertises in its MCP `initialize` capabilities. */
export const MCP_APP_EXTENSION = "io.modelcontextprotocol/ui";
/** The most bytes of HTML a view keeps. */
export const MCP_APP_HTML_MAX_BYTES = 4 * 1024 * 1024;
/** The most bytes of JSON a tool result handed to a view keeps (past it, `structuredContent` goes). */
export const MCP_APP_RESULT_MAX_BYTES = 1024 * 1024;
/** The file name a view is served under. */
export const MCP_APP_VIEW_FILE = "view.html";
/** The most characters a `ui/message` or `ui/update-model-context` text keeps. */
export const MCP_APP_TEXT_MAX = 16_000;

// ---------------------------------------------------------------- tool metadata

export interface McpUiToolMeta {
  readonly resourceUri: string;
  /** `model`, `app`; absent means both (spec). */
  readonly visibility: ReadonlyArray<"model" | "app"> | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A tool `_meta`'s MCP Apps members: `ui.resourceUri` (or the deprecated flat `ui/resourceUri`) and `ui.visibility`. */
export const uiOf = (meta: unknown): McpUiToolMeta | null => {
  if (!isRecord(meta)) return null;
  const ui = meta["ui"];
  const nested = isRecord(ui) && typeof ui["resourceUri"] === "string" ? ui["resourceUri"] : null;
  const flat = typeof meta["ui/resourceUri"] === "string" ? meta["ui/resourceUri"] : null;
  const resourceUri = nested ?? flat;
  if (resourceUri === null || !resourceUri.startsWith("ui://")) return null;
  const raw = isRecord(ui) ? ui["visibility"] : undefined;
  const visibility = Array.isArray(raw)
    ? raw.filter((v): v is "model" | "app" => v === "model" || v === "app")
    : null;
  return { resourceUri, visibility };
};

/** Whether a view may call a tool with this `_meta` (`visibility` includes `app`; absent = yes). */
export const appCallable = (meta: unknown): boolean => {
  if (!isRecord(meta)) return true;
  const ui = meta["ui"];
  if (!isRecord(ui) || !Array.isArray(ui["visibility"])) return true;
  return ui["visibility"].includes("app");
};

/** The normalised server name the CLI uses in `mcp__<server>__<tool>` (`[^a-zA-Z0-9_-]` → `_`). */
export const normaliseMcpName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, "_");

/** `mcp__<server>__<tool>` split, or null. The server part is the normalised name. */
export const splitMcpToolName = (name: string): { server: string; tool: string } | null => {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m === null ? null : { server: m[1]!, tool: m[2]! };
};

// ---------------------------------------------------------------- CSP

export const McpUiCsp = Schema.Struct({
  connectDomains: Schema.optionalKey(Schema.Array(Schema.String)),
  resourceDomains: Schema.optionalKey(Schema.Array(Schema.String)),
  frameDomains: Schema.optionalKey(Schema.Array(Schema.String)),
  baseUriDomains: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type McpUiCsp = typeof McpUiCsp.Type;

const CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const;
const MAX_DOMAINS = 32;

/**
 * One declared origin, or null when it is not one this host lets into a CSP: `https://host[:port]`,
 * `wss://host[:port]` (a `*.` wildcard label allowed first), or `http://`/`ws://` on `localhost` or
 * `127.0.0.1`. Paths, quotes, spaces and semicolons never pass (no directive injection).
 */
export const cspOrigin = (raw: string): string | null => {
  const m = /^(https|wss|http|ws):\/\/((?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*)(:\d{1,5})?\/?$/i.exec(raw.trim());
  if (m === null) return null;
  const scheme = m[1]!.toLowerCase();
  const host = m[2]!.toLowerCase();
  if ((scheme === "http" || scheme === "ws") && host !== "localhost" && host !== "127.0.0.1") return null;
  return `${scheme}://${host}${m[3] ?? ""}`;
};

/** A resource `_meta.ui.csp`, its origins filtered (`cspOrigin`) and bounded; `{}` when absent or bad. */
export const cleanCsp = (raw: unknown): McpUiCsp => {
  if (!isRecord(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const key of CSP_KEYS) {
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    const kept = [...new Set(list.flatMap((v) => (typeof v === "string" ? [cspOrigin(v)] : [])).filter((v): v is string => v !== null))];
    if (kept.length > 0) out[key] = kept.slice(0, MAX_DOMAINS);
  }
  return out as McpUiCsp;
};

/**
 * The CSP a view is served with (spec "Sandbox proxy" defaults, plus `sandbox` for an opaque origin):
 * the view's own cap path (`self`), inline script and style, and only the origins it declared.
 */
export const mcpAppCsp = (self: string, csp: McpUiCsp): string => {
  const res = (csp.resourceDomains ?? []).join(" ");
  const join = (...parts: string[]) => parts.filter((p) => p !== "").join(" ");
  return [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    `script-src ${join("'unsafe-inline'", self, res)}`,
    `style-src ${join("'unsafe-inline'", self, res)}`,
    `img-src ${join(self, "data: blob:", res)}`,
    `font-src ${join(self, "data:", res)}`,
    `media-src ${join(self, "data: blob:", res)}`,
    `connect-src ${csp.connectDomains?.length ? csp.connectDomains.join(" ") : "'none'"}`,
    `frame-src ${csp.frameDomains?.length ? csp.frameDomains.join(" ") : "'none'"}`,
    `base-uri ${csp.baseUriDomains?.length ? csp.baseUriDomains.join(" ") : "'none'"}`,
    "object-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
  ].join("; ");
};

// ---------------------------------------------------------------- adapter signals

/**
 * How the host can open its own client to the view's server (the CLI's `mcpServerStatus().config`).
 * Server memory only: env and header values may be secrets.
 */
export type McpConnection =
  | { readonly type: "stdio"; readonly command: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> }
  | { readonly type: "http" | "sse"; readonly url: string; readonly headers: Readonly<Record<string, string>> };

/** Reads a CLI-reported server config as a connection; null for anything the host cannot dial (sdk, claude.ai). */
export const connectionOf = (config: unknown): McpConnection | null => {
  if (!isRecord(config)) return null;
  const strings = (v: unknown): Record<string, string> =>
    isRecord(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
  const type = config["type"] ?? "stdio";
  if (type === "stdio" && typeof config["command"] === "string") {
    const args = Array.isArray(config["args"]) ? config["args"].filter((a): a is string => typeof a === "string") : [];
    return { type: "stdio", command: config["command"], args, env: strings(config["env"]) };
  }
  if ((type === "http" || type === "sse") && typeof config["url"] === "string") {
    return { type, url: config["url"], headers: strings(config["headers"]) };
  }
  return null;
};

/** The adapter read a tool's view while the tool runs. NOT an `EventBody`: the server stores it. */
export interface McpAppViewSignal {
  readonly type: "mcp-app-view";
  readonly toolCallId: string;
  /** The server's name as the CLI reports it (`mcpServerStatus().name`). */
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly html: string;
  readonly csp: McpUiCsp;
  readonly prefersBorder: boolean;
  readonly toolDescription: string;
  /** Null: the host cannot open its own client (the view is read-only). */
  readonly connection: McpConnection | null;
}

/** That tool's result, as the view gets it (`CallToolResult`). NOT an `EventBody`. */
export interface McpAppResultSignal {
  readonly type: "mcp-app-result";
  readonly toolCallId: string;
  readonly result: Schema.Json;
}

/** A `CallToolResult`-shaped JSON value bounded to `MCP_APP_RESULT_MAX_BYTES` (`structuredContent` and `_meta` go first). */
export const boundResult = (result: Record<string, unknown>): Schema.Json => {
  const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;
  if (size(result) <= MCP_APP_RESULT_MAX_BYTES) return result as Schema.Json;
  const { structuredContent: _s, _meta: _m, ...rest } = result;
  if (size(rest) <= MCP_APP_RESULT_MAX_BYTES) return rest as Schema.Json;
  return { content: [{ type: "text", text: "The result is too large to show." }], isError: result["isError"] === true };
};

/** The event a stored view leaves in the thread (its HTML, input and result live in `mcp_app_views`). */
export const McpAppEvent = Schema.Struct({
  type: Schema.Literal("mcp-app"),
  toolCallId: Schema.String,
  server: Schema.String,
  tool: Schema.String,
  resourceUri: Schema.String,
});

// ---------------------------------------------------------------- RPCs

export const McpAppUnavailableReason = Schema.Literals(["not-found", "read-only", "not-app-tool", "denied", "failed", "busy"]);
export type McpAppUnavailableReason = typeof McpAppUnavailableReason.Type;

export class McpAppUnavailable extends Schema.TaggedError<McpAppUnavailable>()("McpAppUnavailable", {
  reason: McpAppUnavailableReason,
  message: Schema.String,
}) {}

export const McpAppOpened = Schema.Struct({
  /** Server-relative: `FRAME_PATH/<cap>/view.html`. */
  url: Schema.String,
  toolName: Schema.String,
  toolDescription: Schema.String,
  toolInput: Schema.Json,
  /** Null while the tool runs. */
  toolResult: Schema.NullOr(Schema.Json),
  prefersBorder: Schema.Boolean,
  /** The view's `tools/call` can reach its server. */
  interactive: Schema.Boolean,
});
export type McpAppOpened = typeof McpAppOpened.Type;

const ViewRef = { threadId: Schema.String, toolCallId: Schema.String };
const AppErrors = Schema.Union([McpAppUnavailable, NotFound, DbError]);

export const McpAppRpcs = RpcGroup.make(
  /** The view of one tool call: a frame cap and what the view is handed. */
  Rpc.make("OpenMcpApp", { payload: ViewRef, success: McpAppOpened, error: AppErrors }),
  /** A view's `tools/call`: its own server, an app-visible tool, through the approval gate. */
  Rpc.make("McpAppCallTool", {
    payload: { ...ViewRef, name: Schema.String, arguments: Schema.Json },
    success: Schema.Struct({ result: Schema.Json }),
    error: AppErrors,
  }),
  /** A view's `resources/read` on its own server. */
  Rpc.make("McpAppReadResource", {
    payload: { ...ViewRef, uri: Schema.String },
    success: Schema.Struct({ result: Schema.Json }),
    error: AppErrors,
  }),
  /** A view's `ui/message`: sent at once as the owner's message (queued while a turn runs). */
  Rpc.make("McpAppMessage", { payload: { ...ViewRef, text: Schema.String }, error: AppErrors }),
  /** A view's `ui/update-model-context`: kept for the thread's next owner message (last write wins). */
  Rpc.make("McpAppModelContext", { payload: { ...ViewRef, text: Schema.String }, error: AppErrors }),
);

/** The block the next owner message carries to the agent (never shown in the chat). */
export const modelContextBlock = (entries: ReadonlyArray<{ readonly server: string; readonly text: string }>): string =>
  entries.map((e) => `<app-context server="${e.server.replace(/["<>]/g, "")}">\n${e.text}\n</app-context>`).join("\n") + "\n\n";
