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
