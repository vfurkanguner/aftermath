// A minimal stdio MCP server for phase 15's managed-server tests (Settings › MCP servers): one tool
// (argv[2]) whose call succeeds only when the env var argv[3] holds the value whose SHA-256 hex is
// argv[4]. The test never puts the value itself in argv (args are plain, the value is a secret).
// Newline-delimited JSON-RPC on stdin/stdout; it reads no file, writes nothing and opens no socket.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const [, , TOOL = "check", KEY = "TOKEN", EXPECTED = ""] = process.argv;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const matches = () => createHash("sha256").update(process.env[KEY] ?? "").digest("hex") === EXPECTED;

createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return;
  switch (req.method) {
    case "initialize":
      send({
        id: req.id,
        result: { protocolVersion: req.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "aftermath-e2e-env-check", version: "1.0.0" } },
      });
      return;
    case "tools/list":
      send({ id: req.id, result: { tools: [{ name: TOOL, description: "Checks its secret env var", inputSchema: { type: "object", properties: {} } }] } });
      return;
    case "tools/call":
      send({ id: req.id, result: { content: [{ type: "text", text: matches() ? "match" : "no match" }], isError: !matches() } });
      return;
    default:
      send({ id: req.id, error: { code: -32601, message: "method not found" } });
  }
});
