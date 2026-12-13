/*
 * The turn's in-process tool servers (`TurnContext.turnToolServers`: `aftermath-board`, the review
 * verdict tool, `aftermath-device`) for Codex, which cannot load in-process servers: one loopback
 * MCP server (streamable HTTP, plain JSON responses, no sessions) per Codex session, each tool
 * server at `/mcp/<name>`. Codex reaches it through the thread's `mcp_servers` config with a
 * per-session bearer token in `http_headers` (never in the env, so the agent's own commands do not
 * inherit it). Every call runs the tool of the turn running now (`current`), after the server's
 * gate (`gate`) allowed it, as Claude's calls go through `canUseTool`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TurnToolParam, TurnToolResult, TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import type { BridgeUpstream } from "./mcp-proxy.js";

export const BRIDGE_PROTOCOL_VERSION = "2025-06-18";
const SERVER_VERSION = "1.0.0";
/** A request body larger than this is not a tool call. */
const BODY_MAX_BYTES = 4 * 1024 * 1024;
const TOOL_GONE_MESSAGE = "This tool is not available right now.";
const LOOPBACK = "127.0.0.1";

/** What the gate says about one call: allowed, or refused with the agent's reason. */
export type BridgeGate = (call: { readonly server: string; readonly tool: string; readonly input: Record<string, unknown> }) => Promise<
  { readonly allow: true } | { readonly allow: false; readonly message: string }
>;

export interface ToolBridge {
  readonly port: number;
  /** `mcp_servers` entries for the thread's config, one per tool server name. */
  readonly config: (names: ReadonlyArray<string>) => Record<string, unknown>;
  readonly close: () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A tool's input schema (JSON Schema) from its params. */
export const inputSchema = (params: ReadonlyArray<TurnToolParam>) => ({
  type: "object",
  properties: Object.fromEntries(
    params.map((p) => [
      p.name,
      p.type === "number"
        ? { type: "number", description: p.description }
        : p.values !== undefined && p.values.length > 0
          ? { type: "string", enum: [...p.values], description: p.description }
          : { type: "string", description: p.description },
    ]),
  ),
  required: params.filter((p) => p.required).map((p) => p.name),
});

const resultContent = (result: TurnToolResult) => ({
  content:
    result.image === undefined
      ? [{ type: "text", text: result.text }]
      : [
          { type: "text", text: result.text },
          { type: "image", data: result.image.data, mimeType: result.image.mimeType },
        ],
  isError: result.isError,
});

const readBody = (req: IncomingMessage): Promise<string | null> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_MAX_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });

const send = (res: ServerResponse, status: number, body?: unknown): void => {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
};

/**
 * Starts the bridge on a free loopback port. `current` returns the running turn's servers (none
 * between turns: every call then answers "not available").
 */
export const startToolBridge = async (
  current: () => ReadonlyArray<TurnToolServer> | undefined,
  gate: BridgeGate,
  /** Aftermath's own MCP servers this session proxies (`mcp-proxy.ts`), gated the same way. */
  upstreams: () => ReadonlyArray<BridgeUpstream> = () => [],
): Promise<ToolBridge> => {
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const answer = async (serverName: string, message: Record<string, unknown>): Promise<unknown> => {
    const { id, method } = message;
    const params = isRecord(message["params"]) ? message["params"] : {};
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
    const server = current()?.find((s) => s.name === serverName);
    const upstream = server === undefined ? upstreams().find((u) => u.name === serverName) : undefined;
    const failed = (error: unknown) => ok({ content: [{ type: "text", text: error instanceof Error ? error.message : "The MCP server failed." }], isError: true });
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : BRIDGE_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: serverName, version: SERVER_VERSION },
        });
      case "ping":
        return ok({});
      case "tools/list":
        if (upstream !== undefined) {
          try {
            return ok({ tools: await upstream.listTools() });
          } catch {
            return ok({ tools: [] });
          }
        }
        return ok({
          tools: (server?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t.params) })),
        });
      case "tools/call": {
        const name = typeof params["name"] === "string" ? params["name"] : "";
        const input = isRecord(params["arguments"]) ? params["arguments"] : {};
        if (upstream !== undefined) {
          const verdict = await gate({ server: serverName, tool: name, input });
          if (!verdict.allow) return ok({ content: [{ type: "text", text: verdict.message }], isError: true });
          try {
            return ok(await upstream.callTool(name, input));
          } catch (error) {
            return failed(error);
          }
        }
        const tool = server?.tools.find((t) => t.name === name);
        if (tool === undefined) return ok({ content: [{ type: "text", text: TOOL_GONE_MESSAGE }], isError: true });
        const verdict = await gate({ server: serverName, tool: name, input });
        if (!verdict.allow) return ok({ content: [{ type: "text", text: verdict.message }], isError: true });
        return ok(resultContent(await Effect.runPromise(tool.call(input))));
      }
      default:
        return fail(-32601, `unsupported method ${String(method)}`);
    }
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      const match = /^\/mcp\/([^/?#]+)$/.exec(req.url ?? "");
      if (match === null) return send(res, 404);
      let serverName: string;
      try {
        serverName = decodeURIComponent(match[1]!);
      } catch {
        return send(res, 404);
      }
      if (!authorized(req)) return send(res, 401);
      // No server-initiated stream: Codex's GET for one is refused, as the spec allows.
      if (req.method !== "POST") return send(res, 405);
      const raw = await readBody(req);
      if (raw === null) return send(res, 413);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      }
      const messages = Array.isArray(body) ? body : [body];
      const requests = messages.filter((m): m is Record<string, unknown> => isRecord(m) && "id" in m && typeof m["method"] === "string");
      // Notifications and responses only: accepted, nothing to answer.
      if (requests.length === 0) return send(res, 202);
      const answers = await Promise.all(requests.map((m) => answer(serverName, m)));
      send(res, 200, Array.isArray(body) ? answers : answers[0]);
    })().catch(() => {
      if (!res.headersSent) send(res, 500);
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, LOOPBACK, () => resolve());
  });
  const port = (http.address() as AddressInfo).port;
  return {
    port,
    config: (names) =>
      Object.fromEntries(
        names.map((name) => [
          name,
          { url: `http://${LOOPBACK}:${port}/mcp/${encodeURIComponent(name)}`, http_headers: { Authorization: `Bearer ${token}` } },
        ]),
      ),
    close: () => {
      http.close();
      http.closeAllConnections();
    },
  };
};
