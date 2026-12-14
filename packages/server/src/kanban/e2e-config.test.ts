import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { detectConfig, e2eMcpServer, LOCAL_E2E_BIN } from "./e2e-config.js";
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

/** Installs a stand-in `e2e` CLI at `dir`'s node_modules/.bin. */
const installE2e = (dir: string) => {
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, LOCAL_E2E_BIN), "#!/bin/sh\n");
};

test("a project with an e2e config gets its installed `e2e mcp` pinned to that config", async () => {
  const dir = project({ "pnpm-lock.yaml": "", "e2e.config.ts": "export default {};" });
  installE2e(dir);
  expect(await mcpOf(dir)).toEqual({
    type: "stdio",
    command: join(dir, LOCAL_E2E_BIN),
    args: ["mcp", "--config", join(dir, "e2e.config.ts")],
    env: expect.any(Object),
  });
});

/*
 * Harness card 2026-12-12 (second report batch): a project with an e2e config whose worktree has
 * no installed `e2e` CLI (card worktrees get no install) was still handed `pnpm exec e2e mcp`,
 * which exits at start ("Connection closed") the same way.
 */
test("a project with an e2e config but no installed e2e CLI gets no e2e MCP server", async () => {
  const dir = project({ "pnpm-lock.yaml": "", "e2e.config.ts": "export default {};" });
  expect(await mcpOf(dir)).toBeNull();
});

test("a Yarn Plug'n'Play project (no node_modules) runs it through yarn once installed", async () => {
  const dir = project({ "yarn.lock": "", "e2e.config.ts": "export default {};" });
  expect(await mcpOf(dir)).toBeNull();
  writeFileSync(join(dir, ".pnp.cjs"), "");
  expect(await mcpOf(dir)).toMatchObject({ command: "yarn", args: ["e2e", "mcp", "--config", join(dir, "e2e.config.ts")] });
});

test("an e2e project folder inside the worktree finds the CLI installed at the worktree root", async () => {
  const root = project({ "pnpm-lock.yaml": "" });
  installE2e(root);
  const dir = join(root, "web");
  mkdirSync(dir);
  writeFileSync(join(dir, "e2e.config.ts"), "export default {};");
  const mcp = await Effect.runPromise(Effect.flatMap(detectConfig(dir), (config) => e2eMcpServer(dir, config, root)));
  expect(mcp).toMatchObject({ command: join(root, LOCAL_E2E_BIN), args: ["mcp", "--config", join(dir, "e2e.config.ts")] });
});

/*
 * Harness card 2026-12-12 (third report batch): Aftermath's own project has no e2e config but its
 * card worktrees mirror main's node_modules, so an `e2e` bin can be there. A bin alone must not
 * attach `e2e mcp`: with no config it has nothing to drive and exits at start.
 */
test("a project with an installed e2e CLI but no e2e config gets no e2e MCP server", async () => {
  const dir = project({ "pnpm-lock.yaml": "" });
  installE2e(dir);
  expect(await mcpOf(dir)).toBeNull();
});

/*
 * Harness card 2026-12-12 (fourth report batch): the reported scenario itself, on Aftermath's own
 * repository rather than a stand-in. Its root has no e2e config (it runs `scripts/board-e2e.mjs`
 * as its E2E command) and a pnpm lockfile, so before the fix its test turns were handed
 * `pnpm exec e2e mcp`, which exited at start ("CONNECTION_CLOSED: Connection closed").
 */
test("Aftermath's own repository gets no e2e MCP server on its test turns", async () => {
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  expect(await mcpOf(repo)).toBeNull();
});

/*
 * Harness card #5 (2026-12-12): the same reports kept coming. The engine resolves the e2e project
 * folder (`""` or a folder such as `e2e`) inside the worktree and passes the worktree as the root
 * to search for the CLI. Whichever folder Aftermath's own project points at, its test turn must
 * not get a server, and above all never `pnpm exec e2e mcp`, which exits at start (CONNECTION_CLOSED).
 */
test.each(["", "e2e"])("Aftermath's own worktree with project folder %j gets no e2e MCP server", async (folder) => {
  const worktree = fileURLToPath(new URL("../../../../", import.meta.url));
  const dir = folder === "" ? worktree : join(worktree, folder);
  const server = await Effect.runPromise(
    Effect.flatMap(detectConfig(dir), (config) => e2eMcpServer(dir, config, worktree)),
  );
  expect(server?.command ?? null).not.toBe("pnpm");
  expect(server).toBeNull();
});

test("a test turn without the server is never told one is attached", () => {
  const card = { title: "T", description: "D" };
  expect(testPrompt(card)).toContain("The e2e MCP server is attached");
  const without = testPrompt(card, [], false);
  expect(without).not.toContain("The e2e MCP server is attached");
  expect(without).not.toContain("does not connect");
  expect(without).toContain("no e2e MCP server is attached");
});
