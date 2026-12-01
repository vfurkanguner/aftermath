import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";

/*
 * Phase 9's fake-API tier (spec R9 tier b, Task 0's S1): a loopback stand-in for the Anthropic
 * Messages API that the REAL bundled CLI talks to (`AFTERMATH_TEST_CLAUDE_API`), plus a recording
 * blackhole used as HTTP(S)_PROXY so any egress the CLI attempts is seen and goes nowhere.
 *
 * - Every `POST /v1/messages` takes the next scripted reply: a streamed `tool_use` for Bash, a
 *   streamed text, or an HTTP error status. With nothing scripted it answers a short text (so a
 *   stray request never hangs the CLI). An armed status (`failAll`) answers every request until
 *   `disarm()`: a CLI that retries a 401 must not get a success on its retry.
 * - It records the request count, each request's header facts (the fake key or not, an
 *   `authorization` header or not) and the text of every `tool_result` the CLI sends back. The
 *   recorded texts stay in this process: evidence keeps counts and booleans only.
 * - It binds 127.0.0.1 only and never forwards anything.
 */

const LOOPBACK = "127.0.0.1";
const MESSAGES_PATH = "/v1/messages";
const COUNT_TOKENS_PATH = "/v1/messages/count_tokens";
const BASH_TOOL = "Bash";
const DEFAULT_MODEL = "claude-haiku-4-5";
const UNSCRIPTED_TEXT = "ok";
const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };
const JSON_HEADERS = { "content-type": "application/json" };
const STATUS_ERROR_TYPE: Readonly<Record<number, string>> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  429: "rate_limit_error",
  500: "api_error",
  529: "overloaded_error",
};
const HTTP_NOT_FOUND = 404;
const HTTP_OK = 200;

export type ScriptedReply =
  | { kind: "bash"; command: string }
  | { kind: "text"; text: string }
  | { kind: "status"; status: number }
  /** Phase 12 Task 5: a call of any tool by its model-facing name (an MCP tool: `mcp__<server>__<tool>`). */
  | { kind: "tool"; name: string; input: Record<string, unknown> };
type MessageReply = Extract<ScriptedReply, { kind: "bash" | "text" | "tool" }>;

/** One Bash call, then a closing text once the CLI sends its tool_result back. */
export const bashTurn = (command: string, closing = "done"): ScriptedReply[] => [
  { kind: "bash", command },
  { kind: "text", text: closing },
];

/** An MCP tool's model-facing name: `mcp__<server>__<tool>`. */
const MCP_TOOL_NAME = /mcp__[A-Za-z0-9_-]+?__[A-Za-z0-9_-]+/g;

export type RequestFacts = {
  path: string;
  /** `x-api-key` equals the key the test expects (the fake one). */
  expectedKey: boolean;
  hasAuthorization: boolean;
  stream: boolean;
  /** How many tool_result blocks the request carried. */
  toolResults: number;
  /** The names of the tools the request offered the model (phase 10: shared MCP tools show here). */
  toolNames: string[];
  /**
   * The `mcp__<server>__<tool>` names the CLI offers: in `tools`, in the `system` prompt, or in a
   * `system`-role message or `<system-reminder>` text block (with tool search on, the CLI lists MCP
   * tools as deferred ones, by name, not in `tools`). Never from tool results, assistant text or
   * the owner's own prompt, so an echoed name cannot count as offered (review M2).
   */
  mcpToolNames: string[];
  at: number;
};

export type FakeAnthropic = {
  url: string;
  port: number;
  enqueue: (...replies: ScriptedReply[]) => void;
  /** Answers every Messages request with `status` until `disarm()`. */
  failAll: (status: number) => void;
  disarm: () => void;
  /** `POST /v1/messages` requests seen so far (count_tokens excluded). */
  requests: () => number;
  facts: RequestFacts[];
  /** The text of every tool_result block received, in order (never written to evidence). */
  toolResults: string[];
  /** Replies still queued. */
  pending: () => number;
  /** Called with every Messages request as it arrives (before the reply), e.g. to sample `lsof`. */
  onRequest: (cb: (facts: RequestFacts) => void) => void;
  /**
   * Phase 12 Task 5: decides the reply from the request itself, before the queue: a reply (or a
   * promise of one, which holds the response until it settles), or undefined to fall through to
   * the queue. The CLI's side requests (a title, a quota probe) then cannot take a scripted reply.
   */
  respond: (fn: Responder) => void;
  close: () => Promise<void>;
};

/** `results`: this request's tool_result texts (kept out of `facts`, which evidence may hold). */
export type Responder = (facts: RequestFacts, results: string[]) => MessageReply | Promise<MessageReply> | undefined;

type ContentBlock = { type?: string; text?: string; content?: unknown };
type MessagesBody = { model?: string; stream?: boolean; system?: unknown; messages?: { role?: string; content?: unknown }[]; tools?: { name?: unknown }[] };

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });

/**
 * Every tool_result block's text in the request's last USER message. The bundled CLI ends its
 * messages with a `system`-role entry (a reminder), so the last message is not the user's.
 */
function toolResultTexts(body: MessagesBody): string[] {
  const last = body.messages?.findLast((m) => m?.role === "user");
  if (last === undefined || !Array.isArray(last.content)) return [];
  const out: string[] = [];
  for (const block of last.content as ContentBlock[]) {
    if (block?.type !== "tool_result") continue;
    if (typeof block.content === "string") out.push(block.content);
    else if (Array.isArray(block.content)) {
      out.push((block.content as ContentBlock[]).map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n"));
    }
  }
  return out;
}

/** Review M2: MCP tool names only from where the CLI offers tools (see `RequestFacts.mcpToolNames`). */
function offeredMcpNames(body: MessagesBody): string[] {
  const sources: string[] = [JSON.stringify(body.tools ?? []), JSON.stringify(body.system ?? "")];
  const REMINDER = "<system-reminder>";
  for (const m of body.messages ?? []) {
    if (m?.role === "system") sources.push(JSON.stringify(m.content ?? ""));
    else if (m?.role === "user") {
      const blocks: ContentBlock[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? (m.content as ContentBlock[]) : [];
      for (const b of blocks) if (b?.type === "text" && typeof b.text === "string" && b.text.trimStart().startsWith(REMINDER)) sources.push(b.text);
    }
  }
  return [...new Set(sources.join("\n").match(MCP_TOOL_NAME) ?? [])].sort();
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

let counter = 0;
const nextId = (prefix: string): string => `${prefix}_aftermath_e2e_${Date.now().toString(36)}_${(counter++).toString(36)}`;

const usage = { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** The streamed frames of one assistant message holding `block` (S1's shape). */
function streamFrames(model: string, reply: MessageReply): string {
  const messageId = nextId("msg");
  const start = sse("message_start", {
    type: "message_start",
    message: { id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  let block: string;
  let stopReason: string;
  if (reply.kind === "bash" || reply.kind === "tool") {
    const { name, input: inputObject } = toolCall(reply);
    const input = JSON.stringify(inputObject);
    block =
      sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: nextId("toolu"), name, input: {} },
      }) +
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: input } }) +
      sse("content_block_stop", { type: "content_block_stop", index: 0 });
    stopReason = "tool_use";
  } else {
    block =
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.text } }) +
      sse("content_block_stop", { type: "content_block_stop", index: 0 });
    stopReason = "end_turn";
  }
  return (
    start +
    block +
    sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } }) +
    sse("message_stop", { type: "message_stop" })
  );
}

/** A tool reply's name and input (Bash's input is its command and a description). */
function toolCall(reply: Extract<ScriptedReply, { kind: "bash" | "tool" }>): { name: string; input: Record<string, unknown> } {
  return reply.kind === "bash"
    ? { name: BASH_TOOL, input: { command: reply.command, description: "Run the scripted command" } }
    : { name: reply.name, input: reply.input };
}

/** The same message as one non-streamed JSON body. */
function jsonMessage(model: string, reply: MessageReply): unknown {
  const content = reply.kind === "text" ? [{ type: "text", text: reply.text }] : [{ type: "tool_use", id: nextId("toolu"), ...toolCall(reply) }];
  return {
    id: nextId("msg"),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: reply.kind === "text" ? "end_turn" : "tool_use",
    stop_sequence: null,
    usage,
  };
}

export async function startFakeAnthropic(expectedKey: string): Promise<FakeAnthropic> {
  const queue: ScriptedReply[] = [];
  const facts: RequestFacts[] = [];
  const toolResults: string[] = [];
  const listeners: ((f: RequestFacts) => void)[] = [];
  let responder: Responder | null = null;
  let armed: number | null = null;
  let messages = 0;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const raw = await readBody(req);
    if (req.method === "POST" && path === COUNT_TOKENS_PATH) {
      res.writeHead(HTTP_OK, JSON_HEADERS).end(JSON.stringify({ input_tokens: usage.input_tokens }));
      return;
    }
    if (req.method !== "POST" || path !== MESSAGES_PATH) {
      res.writeHead(HTTP_NOT_FOUND, JSON_HEADERS).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
      return;
    }
    let body: MessagesBody = {};
    try {
      body = JSON.parse(raw) as MessagesBody;
    } catch {
      body = {};
    }
    messages += 1;
    const results = toolResultTexts(body);
    toolResults.push(...results);
    const fact: RequestFacts = {
      path,
      expectedKey: req.headers["x-api-key"] === expectedKey,
      hasAuthorization: req.headers["authorization"] !== undefined,
      stream: body.stream === true,
      toolResults: results.length,
      toolNames: Array.isArray(body.tools) ? body.tools.flatMap((tool) => (typeof tool?.name === "string" ? [tool.name] : [])) : [],
      mcpToolNames: offeredMcpNames(body),
      at: Date.now(),
    };
    facts.push(fact);
    for (const cb of listeners) cb(fact);
    const status = armed ?? (queue[0]?.kind === "status" ? (queue.shift() as { status: number }).status : null);
    if (status !== null) {
      const type = STATUS_ERROR_TYPE[status] ?? "api_error";
      res.writeHead(status, JSON_HEADERS).end(JSON.stringify({ type: "error", error: { type, message: `scripted ${status}` } }));
      return;
    }
    const decided = responder === null ? undefined : await responder(fact, results);
    const next = decided ?? queue.shift();
    const reply: MessageReply = next !== undefined && next.kind !== "status" ? next : { kind: "text", text: UNSCRIPTED_TEXT };
    const model = typeof body.model === "string" ? body.model : DEFAULT_MODEL;
    if (body.stream === true) {
      res.writeHead(HTTP_OK, SSE_HEADERS);
      res.end(streamFrames(model, reply));
    } else {
      res.writeHead(HTTP_OK, JSON_HEADERS).end(JSON.stringify(jsonMessage(model, reply)));
    }
  };

  const server: HttpServer = createHttpServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, JSON_HEADERS);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://${LOOPBACK}:${port}`,
    port,
    enqueue: (...replies) => queue.push(...replies),
    failAll: (status) => (armed = status),
    disarm: () => (armed = null),
    requests: () => messages,
    facts,
    toolResults,
    pending: () => queue.length,
    onRequest: (cb) => listeners.push(cb),
    respond: (fn) => {
      responder = fn;
    },
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type Blackhole = {
  url: string;
  port: number;
  /** `host:port` of every CONNECT, and the host of every plain proxied request. */
  hosts: string[];
  close: () => Promise<void>;
};

/** A 127.0.0.1 "proxy" that records where the client wanted to go and closes the socket. */
export async function startBlackhole(): Promise<Blackhole> {
  const hosts: string[] = [];
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    let head = "";
    socket.on("data", (chunk: Buffer) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n");
      if (end < 0) return;
      const [method = "", target = ""] = head.slice(0, end).split(" ");
      if (method === "CONNECT") hosts.push(target);
      else {
        try {
          hosts.push(new URL(target).host);
        } catch {
          hosts.push(target);
        }
      }
      socket.destroy();
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://${LOOPBACK}:${port}`,
    port,
    hosts,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
