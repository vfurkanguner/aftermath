import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { boundResult, cleanCsp, type McpConnection, type McpAppViewSignal, uiOf } from "@aftermath/contracts";

/*
 * The scripted `mcpApp` step's MCP side (spec 2026-12-07): a stdio JSON-RPC client that does what
 * the agent CLI does for a tool with a view: handshake, `tools/list`, `resources/read` of the view,
 * `tools/call`. Never throws: a failure is an error result.
 */

const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 30_000;
const SERVER_ENV_PREFIX = "AFTERMATH_";

export interface McpAppRun {
  readonly view: Omit<McpAppViewSignal, "type" | "toolCallId" | "connection"> | null;
  readonly result: Record<string, unknown>;
}

export interface McpAppSpec {
  readonly server: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly tool: string;
  readonly input: unknown;
}

/** The step's command and args with `{{node}}` and `{{fixtures}}` filled; the env a Node child needs. */
export const resolveCommand = (
  spec: Pick<McpAppSpec, "command" | "args">,
  fixturesDir: string,
): McpConnection & { readonly type: "stdio" } => {
  const node = spec.command === "{{node}}";
  // E2E names its own Node (`AFTERMATH_TEST_NODE`); otherwise this process's binary, which an
  // Electron utility process runs as Node with `ELECTRON_RUN_AS_NODE`.
  const testNode = process.env["AFTERMATH_TEST_NODE"];
  return {
    type: "stdio",
    command: node ? (testNode ?? process.execPath) : spec.command,
    args: spec.args.map((a) => a.replaceAll("{{fixtures}}", fixturesDir)),
    env: node && testNode === undefined ? { ELECTRON_RUN_AS_NODE: "1" } : {},
  };
};

export const runMcpApp = (spec: McpAppSpec, connection: McpConnection & { readonly type: "stdio" }, cwd: string): Promise<McpAppRun> =>
  new Promise((resolve) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith(SERVER_ENV_PREFIX)) env[key] = value;
    }
    const child = spawn(connection.command, [...connection.args], { cwd, env: { ...env, ...connection.env }, stdio: ["pipe", "pipe", "ignore"] });
    let view: McpAppRun["view"] = null;
    let done = false;
    const finish = (result: Record<string, unknown>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin?.end();
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      resolve({ view, result });
    };
    const fail = (text: string) => finish({ content: [{ type: "text", text }], isError: true });
    const timer = setTimeout(() => fail("timeout"), TIMEOUT_MS);
    const send = (msg: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    let description = "";
    let resourceUri: string | null = null;
    child.on("error", () => fail("spawn failed"));
    child.stdin?.on("error", () => {});
    child.on("close", () => fail("server exited"));
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (msg.error !== undefined && msg.id !== undefined) return fail(msg.error.message ?? "error");
      const result = msg.result ?? {};
      if (msg.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list" });
      } else if (msg.id === 2) {
        const tools = Array.isArray(result["tools"]) ? (result["tools"] as Array<{ name?: string; description?: string; _meta?: unknown }>) : [];
        const tool = tools.find((t) => t.name === spec.tool);
        description = tool?.description ?? "";
        resourceUri = uiOf(tool?._meta)?.resourceUri ?? null;
        if (resourceUri === null) send({ id: 4, method: "tools/call", params: { name: spec.tool, arguments: spec.input } });
        else send({ id: 3, method: "resources/read", params: { uri: resourceUri } });
      } else if (msg.id === 3) {
        const contents = Array.isArray(result["contents"]) ? (result["contents"] as Array<Record<string, unknown>>) : [];
        const item = contents[0];
        if (item !== undefined && typeof item["text"] === "string" && resourceUri !== null) {
          const meta = item["_meta"] as { ui?: { csp?: unknown; prefersBorder?: unknown } } | undefined;
          view = {
            server: spec.server,
            tool: spec.tool,
            resourceUri,
            html: item["text"],
            csp: cleanCsp(meta?.ui?.csp),
            prefersBorder: meta?.ui?.prefersBorder !== false,
            toolDescription: description,
          };
        }
        send({ id: 4, method: "tools/call", params: { name: spec.tool, arguments: spec.input } });
      } else if (msg.id === 4) {
        finish(boundResult(result) as Record<string, unknown>);
      }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "aftermath-scripted", version: "0" } } });
  });

/** The result's text, as the model's tool row shows it. */
export const resultText = (result: Record<string, unknown>): string =>
  Array.isArray(result["content"])
    ? (result["content"] as Array<{ type?: string; text?: string }>).flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n")
    : "";
