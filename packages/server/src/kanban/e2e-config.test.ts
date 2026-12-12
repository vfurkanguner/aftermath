import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { detectConfig, e2eMcpServer } from "./e2e-config.js";
import { testPrompt } from "./prompt.js";

/*
 * Harness card 2026-12-12: Test (e2e) turns of a project that runs its tests with its own E2E
 * command (no e2e config, no `e2e` CLI: Aftermath's own project) were handed `pnpm exec e2e mcp`,
 * which exited at start, so every turn reported "Connection closed".
 */

const dirs: string[] = [];
const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-config-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const mcpOf = (dir: string) =>
  Effect.runPromise(Effect.flatMap(detectConfig(dir), (config) => e2eMcpServer(dir, config)));

test("a project with only an E2E command gets no e2e MCP server", async () => {
  const dir = project({ "pnpm-lock.yaml": "" });
  expect(await mcpOf(dir)).toBeNull();
});

test("a project with an e2e config gets `e2e mcp` pinned to that config", async () => {
  const dir = project({ "pnpm-lock.yaml": "", "e2e.config.ts": "export default {};" });
  expect(await mcpOf(dir)).toEqual({
    type: "stdio",
    command: "pnpm",
    args: ["exec", "e2e", "mcp", "--config", join(dir, "e2e.config.ts")],
    env: expect.any(Object),
  });
});

test("a test turn without the server is never told one is attached", () => {
  const card = { title: "T", description: "D" };
  expect(testPrompt(card)).toContain("The e2e MCP server is attached");
  const without = testPrompt(card, [], false);
  expect(without).not.toContain("The e2e MCP server is attached");
  expect(without).not.toContain("does not connect");
  expect(without).toContain("no e2e MCP server is attached");
});
