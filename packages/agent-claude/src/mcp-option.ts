import type { TurnContext } from "@aftermath/contracts";
import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";

/*
 * The SDK's `mcpServers` option for a non-default account's turn (spec §11.9, ruling 11.6.23):
 * the default account's shared user-scope servers, minus every name the account defines itself.
 *
 * Precedence probe (T13 Step 2, bundled CLI 2.1.332): with the account's own
 * `<config dir>/.claude.json` and `--mcp-config` (what the SDK makes of this option) both defining
 * one name, the option's server is the one the CLI starts. So the account's own server wins only
 * because its name is dropped here.
 *
 * Ruling P10-R27: the adapter sets `mcpServersDelivery: "initialize"`, so the SDK sends the option
 * over the child's stdin (its initialize request), never as a `--mcp-config <json>` argument.
 * This module never logs.
 */

/** The shape `resolveSharedMcp` returns (the server's type, structurally). */
export interface SharedMcpServers {
  readonly servers: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/**
 * A fresh null-prototype map of the shared entries whose names are not in `own` (all of them when
 * `own` is `null`), entries unmodified; `undefined` when nothing is left.
 */
export const buildMcpOption = (
  shared: SharedMcpServers,
  own: ReadonlySet<string> | null,
): Options["mcpServers"] | undefined => {
  const option = Object.create(null) as Record<string, McpServerConfig>;
  let kept = 0;
  for (const name of Object.keys(shared.servers)) {
    if (own !== null && own.has(name)) continue;
    // Validated by the server's reader: stdio, sse or http only, never `sdk`.
    option[name] = shared.servers[name] as unknown as McpServerConfig;
    kept += 1;
  }
  return kept === 0 ? undefined : option;
};

/**
 * The turn's own MCP servers (a Test card's test-writing turn: `e2e mcp`) added to the option, a
 * same-named shared server replaced; the option unchanged when the turn has none. Only the turn
 * that carries them gets them: nothing here is remembered.
 */
export const withTurnMcp = (
  option: Options["mcpServers"] | undefined,
  turn: TurnContext["turnMcpServers"],
): Options["mcpServers"] | undefined => {
  if (turn === undefined) return option;
  const names = Object.keys(turn);
  if (names.length === 0) return option;
  const merged = Object.create(null) as Record<string, McpServerConfig>;
  if (option !== undefined) for (const name of Object.keys(option)) merged[name] = option[name] as McpServerConfig;
  for (const name of names) {
    const server = turn[name];
    if (server === undefined) continue;
    merged[name] = { type: "stdio", command: server.command, args: [...server.args], env: { ...server.env } };
  }
  return merged;
};

/**
 * The project's Aftermath-managed servers (Settings › MCP servers, an owner chat's turn) added to
 * the option, a same-named shared server replaced; the option unchanged when there are none. The
 * option beats the CLI's own config on a name (the precedence probe above), so these win over the
 * user's and the repo's servers too; `withTurnMcp` runs after this and wins over them. Values may
 * be secrets: copied into the option only, never logged.
 */
export const withProjectMcp = (
  option: Options["mcpServers"] | undefined,
  project: TurnContext["projectMcpServers"],
): Options["mcpServers"] | undefined => {
  if (project === undefined) return option;
  const names = Object.keys(project);
  if (names.length === 0) return option;
  const merged = Object.create(null) as Record<string, McpServerConfig>;
  if (option !== undefined) for (const name of Object.keys(option)) merged[name] = option[name] as McpServerConfig;
  for (const name of names) {
    const server = project[name];
    if (server === undefined) continue;
    merged[name] =
      server.type === "stdio"
        ? { type: "stdio", command: server.command, args: [...server.args], env: { ...server.env } }
        : { type: server.type, url: server.url, headers: { ...server.headers } };
  }
  return merged;
};
