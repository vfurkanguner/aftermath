import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vite-plus/test";
import { resolveCommand, resultText, runMcpApp } from "./mcp-app-step.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../e2e/fixtures/agent/phase-15-mcp-apps");
const cwd = mkdtempSync(join(tmpdir(), "mcp-app-step-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

test("plays the CLI's part: the view, then the call's result", async () => {
  const spec = { server: "counter", command: "{{node}}", args: ["{{fixtures}}/../../mcp/mcp-app-server.mjs"], tool: "show_counter", input: { start: 4 } };
  const connection = resolveCommand(spec, FIXTURES);
  expect(connection.args[0]).toBe(`${FIXTURES}/../../mcp/mcp-app-server.mjs`);
  const run = await runMcpApp(spec, connection, cwd);
  expect(run.view?.resourceUri).toBe("ui://counter/view");
  expect(run.view?.html).toContain("<title>Counter view</title>");
  expect(run.view?.prefersBorder).toBe(true);
  expect(run.result["structuredContent"]).toEqual({ count: 4 });
  expect(resultText(run.result)).toBe("count is 4");
}, 30_000);

test("a tool without a view gives no view", async () => {
  const spec = { server: "counter", command: "{{node}}", args: ["{{fixtures}}/../../mcp/mcp-app-server.mjs"], tool: "model_only", input: {} };
  const run = await runMcpApp(spec, resolveCommand(spec, FIXTURES), cwd);
  expect(run.view).toBeNull();
  expect(run.result["isError"]).not.toBe(true);
}, 30_000);
