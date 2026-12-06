import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vite-plus/test";
import { configuredServers, expandVars } from "./config-servers.js";
import { makeMcpProxy } from "./proxy.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(here, "../../../../e2e/fixtures/mcp/mcp-app-server.mjs");
const cwd = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
const proxy = makeMcpProxy(60_000);
const connection = { type: "stdio" as const, command: process.execPath, args: [FIXTURE], env: { ELECTRON_RUN_AS_NODE: "1" } };

afterAll(async () => {
  await proxy.closeAll();
  rmSync(cwd, { recursive: true, force: true });
});

test("lists, calls and reads through one kept client", async () => {
  const tools = await proxy.listTools(cwd, "counter", connection);
  expect(tools.map((t) => t.name)).toEqual(["show_counter", "increment", "model_only"]);
  await proxy.callTool(cwd, "counter", connection, "show_counter", { start: 2 });
  const result = await proxy.callTool(cwd, "counter", connection, "increment", { by: 1 });
  expect(result["structuredContent"]).toEqual({ count: 3 });
  const read = await proxy.readResource(cwd, "counter", connection, "ui://counter/view");
  expect(JSON.stringify(read)).toContain("text/html;profile=mcp-app");
  // One server process served every call (its counter kept its state), in the thread's cwd.
  expect(readFileSync(join(cwd, ".mcp-app-log"), "utf8").trim().split("\n")).toEqual(["show_counter 2", "increment 3"]);
}, 30_000);

test("a server that cannot start fails the call", async () => {
  await expect(proxy.listTools(cwd, "gone", { type: "stdio", command: join(cwd, "no-such-binary"), args: [], env: {} })).rejects.toThrow();
}, 30_000);

test("configured servers: the user's project entry, the repo, then the user's own; vars expanded", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-home-"));
  const repo = mkdtempSync(join(tmpdir(), "mcp-repo-"));
  try {
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { a: { command: "user-a" }, c: { type: "http", url: "https://c" } }, projects: { [repo]: { mcpServers: { a: { command: "project-a" } } } } }),
    );
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { a: { command: "repo-a" }, b: { command: "repo-b" } } }));
    const servers = await configuredServers(repo, home);
    expect(servers.map((s) => `${s.name}:${s.source}`)).toEqual(["a:user-project", "b:repo", "c:user"]);
    expect(expandVars("${TOKEN}-${MISSING:-x}", { TOKEN: "t" })).toBe("t-x");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
