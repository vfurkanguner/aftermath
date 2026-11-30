import type { TurnContext, TurnToolParam, TurnToolServer } from "@aftermath/contracts";
import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";
import { Effect } from "effect";
import { z } from "zod";

/*
 * Phase 13 (agent card tools): the turn's in-process tool servers (`TurnContext.turnToolServers`,
 * e.g. `aftermath-board`) as SDK servers (`createSdkMcpServer`, `type: "sdk"`), added to the
 * turn's `mcpServers` option for that turn only. Their handlers run in the server process and
 * already know the calling thread and turn. They are allowed without an approval ask
 * (`isTurnTool`): their own scope and depth checks are the guard, and the owner sees every
 * action on the card. Nothing here is remembered between turns.
 */

/** The SDK functions this module needs (loaded with `query`, on the first turn). */
export type SdkServerFns = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "createSdkMcpServer" | "tool">;

const SERVER_VERSION = "1.0.0";

/** Tool names per SDK server config this module built: what an echo turn reports. */
const builtTools = new WeakMap<object, ReadonlyArray<string>>();

/** The tool names of an SDK server config `withTurnTools` built; undefined for any other entry. */
export const turnToolNamesOf = (config: unknown): ReadonlyArray<string> | undefined =>
  typeof config === "object" && config !== null ? builtTools.get(config) : undefined;

const paramSchema = (param: TurnToolParam) => {
  const values = param.values;
  const base =
    values !== undefined && values.length > 0
      ? z.enum(values as [string, ...string[]]).describe(param.description)
      : z.string().describe(param.description);
  return param.required ? base : base.optional();
};

/** The option with the turn's tool servers added (a same-named entry replaced); unchanged without any. */
export const withTurnTools = (
  option: Options["mcpServers"] | undefined,
  servers: TurnContext["turnToolServers"],
  sdk: SdkServerFns,
): Options["mcpServers"] | undefined => {
  if (servers === undefined || servers.length === 0) return option;
  const merged = Object.create(null) as Record<string, McpServerConfig>;
  if (option !== undefined) for (const name of Object.keys(option)) merged[name] = option[name] as McpServerConfig;
  for (const server of servers) merged[server.name] = sdkServer(server, sdk);
  return merged;
};

const sdkServer = (server: TurnToolServer, sdk: SdkServerFns): McpServerConfig => {
  const config = sdk.createSdkMcpServer({
    name: server.name,
    version: SERVER_VERSION,
    // In the prompt from the first turn on: the agent should not need a tool search to find them.
    alwaysLoad: true,
    tools: server.tools.map((t) =>
      sdk.tool(
        t.name,
        t.description,
        Object.fromEntries(t.params.map((p) => [p.name, paramSchema(p)])),
        async (args) => {
          const result = await Effect.runPromise(t.call(args as Record<string, unknown>));
          return { content: [{ type: "text" as const, text: result.text }], isError: result.isError };
        },
      ),
    ),
  });
  builtTools.set(config, server.tools.map((t) => t.name));
  return config;
};

/** True for `mcp__<server>__<tool>` of one of the turn's own tool servers. */
export const isTurnTool = (servers: TurnContext["turnToolServers"], toolName: string): boolean =>
  servers?.some((s) => s.tools.some((t) => toolName === `mcp__${s.name}__${t.name}`)) ?? false;
