import type { TurnContext, TurnToolParam, TurnToolServer } from "@aftermath/contracts";
import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";
import { Effect } from "effect";
import { z } from "zod";

/*
 * Phase 13 (agent card tools): the turn's in-process tool servers (`TurnContext.turnToolServers`,
 * e.g. `aftermath-board`, and phase 12's `aftermath-device`) as SDK servers (`createSdkMcpServer`, `type: "sdk"`), added to the
 * turn's `mcpServers` option for that turn only. Their handlers run in the server process and
 * already know the calling thread and turn. Their calls go through `canUseTool` like any tool
 * (review I2): an ask-mode thread asks the owner for create/move/update; listing is read-only.
 * Nothing here is remembered between turns.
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
    param.type === "number"
      ? z.number().describe(param.description)
      : values !== undefined && values.length > 0
        ? z.enum(values as [string, ...string[]]).describe(param.description)
        : z.string().describe(param.description);
  return param.required ? base : base.optional();
};

/**
 * The turn's tool servers whose handlers a call reaches. A long-lived session (one `claude` child
 * across turns) builds its servers once, from its first turn; each call then runs the tool of
 * the turn running now, which knows that turn's thread and id.
 */
export type CurrentTurnTools = () => TurnContext["turnToolServers"];

/** The tool error a call gets when the running turn has no such tool (it changed between turns). */
const TOOL_GONE_MESSAGE = "This tool is not available right now.";

/** The option with the turn's tool servers added (a same-named entry replaced); unchanged without any. */
export const withTurnTools = (
  option: Options["mcpServers"] | undefined,
  servers: TurnContext["turnToolServers"],
  sdk: SdkServerFns,
  current?: CurrentTurnTools,
): Options["mcpServers"] | undefined => {
  if (servers === undefined || servers.length === 0) return option;
  const merged = Object.create(null) as Record<string, McpServerConfig>;
  if (option !== undefined) for (const name of Object.keys(option)) merged[name] = option[name] as McpServerConfig;
  for (const server of servers) merged[server.name] = sdkServer(server, sdk, current);
  return merged;
};

/** What a session compares between turns: the servers' and tools' names, descriptions and params. */
export const turnToolsShape = (servers: TurnContext["turnToolServers"]): unknown =>
  (servers ?? []).map((s) => ({
    name: s.name,
    tools: s.tools.map((t) => ({ name: t.name, description: t.description, params: t.params })),
  }));

const sdkServer = (server: TurnToolServer, sdk: SdkServerFns, current?: CurrentTurnTools): McpServerConfig => {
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
          const live =
            current === undefined
              ? t
              : current()
                  ?.find((s) => s.name === server.name)
                  ?.tools.find((x) => x.name === t.name);
          if (live === undefined) return { content: [{ type: "text" as const, text: TOOL_GONE_MESSAGE }], isError: true };
          const result = await Effect.runPromise(live.call(args as Record<string, unknown>));
          const text = { type: "text" as const, text: result.text };
          // Phase 12 (`device_screenshot`): the picture after its text, as an MCP image block.
          const content =
            result.image === undefined
              ? [text]
              : [text, { type: "image" as const, data: result.image.data, mimeType: result.image.mimeType }];
          return { content, isError: result.isError };
        },
      ),
    ),
  });
  builtTools.set(config, server.tools.map((t) => t.name));
  return config;
};
