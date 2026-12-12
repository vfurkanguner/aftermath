import { homedir } from "node:os";
import {
  buildMcpOption,
  claudeAccountRecipe,
  isLoopbackTestApi,
  makeClaudeAdapter,
  replaySdkFrames,
  type CredentialSource,
  type TestApi,
} from "@aftermath/agent-claude";
import { CODEX_INFO, codexAccountRecipe, makeCodexAdapter } from "@aftermath/agent-codex";
import { makeScriptedAdapter } from "@aftermath/agent-scripted";
import type {
  AccountContext,
  AccountMcpShare,
  AgentAdapter,
  AgentId,
  AgentInfo,
} from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { ownMcpNames, resolveSharedMcp } from "../accounts/mcp-share.js";
import { agentChildHooks, endThreadTree } from "./agent-pids.js";

/** At most this many turns' credential sources wait to be taken (oldest dropped first). */
const CREDENTIAL_SOURCES_MAX = 256;

/** The one seam that maps an agent id to its adapter. */
export class AgentRegistry extends Context.Service<
  AgentRegistry,
  {
    readonly get: (id: AgentId) => AgentAdapter;
    readonly list: () => ReadonlyArray<AgentInfo>;
    /**
     * True when `claude` is the real adapter on the fake-API tier (server test mode, never
     * packaged). Chat refuses default-account turns in this mode; the adapter refuses them too.
     */
    readonly testApiMode: boolean;
    /**
     * The credential warning a turn's init frame reported (`notOwnLogin`; always false for the
     * default account), taken once: `undefined` when the turn reported none (older CLIs, a turn
     * that failed before init, scripted steps).
     */
    readonly takeCredentialWarning: (turnId: string) => boolean | undefined;
    /**
     * Where each non-default account's shared-MCP state goes after its turn resolved it (spec
     * §11.9): counts and a reason tag only. One listener (the account service, which is built on
     * top of this registry and so cannot be one of its dependencies); a later call replaces it.
     */
    readonly onMcpShare: (listener: (accountId: string, share: AccountMcpShare) => void) => void;
    /**
     * Codex as a second agent: where the Codex adapter gets an account's API key (sealed by
     * `CodexKeys`, opened at each app-server start); `null`: the CLI's own login. One source; a
     * later call replaces it. Absent: every Codex account uses its CLI login.
     */
    readonly setApiKeySource: (source: (account: AccountContext) => Promise<string | null>) => void;
  }
>()("aftermath/AgentRegistry") {}

export interface AgentRegistryOptions {
  /** `ServerConfig.testClaudeApi` (undefined when packaged): the fake-API tier's stand-in. */
  readonly testApi?: TestApi;
}

/**
 * Scripted (fixture replay) when `scriptedAgentDir` is set, the Agent SDK otherwise. With
 * `opts.testApi` (a loopback URL), `claude` is the REAL adapter on the fake-API tier even when
 * the scripted dir is set. `opts` is optional so `http.ts` compiles unchanged until it passes it.
 */
export const agentRegistryLayer = (
  scriptedAgentDir: string | undefined,
  opts: AgentRegistryOptions = {},
) =>
  Layer.effect(
    AgentRegistry,
    Effect.sync(() => {
      const warnings = new Map<string, boolean>();
      const onCredentialSource = (signal: CredentialSource): void => {
        warnings.delete(signal.turnId);
        if (warnings.size >= CREDENTIAL_SOURCES_MAX) {
          const oldest = warnings.keys().next().value;
          if (oldest !== undefined) warnings.delete(oldest);
        }
        warnings.set(signal.turnId, signal.notOwnLogin);
      };
      // Only a loopback URL turns the mode on; anything else is ignored (said so, never the URL).
      const testApi =
        opts.testApi !== undefined && isLoopbackTestApi(opts.testApi) ? opts.testApi : undefined;
      let mcpShareListener: ((accountId: string, share: AccountMcpShare) => void) | undefined;
      // A non-default account's turn only (the adapter never asks for the default account): the
      // default account's `~/.claude.json` servers, minus the names this account defines itself
      // (the precedence probe found the option beating the account's own server).
      const sharedMcpServers = async (account: AccountContext) => {
        if (account.configDir === null) return undefined;
        const shared = await resolveSharedMcp(homedir());
        const own = shared.count === 0 ? null : await ownMcpNames(account.configDir);
        const option = buildMcpOption(shared, own);
        try {
          mcpShareListener?.(account.id, {
            count: option === undefined ? 0 : Object.keys(option).length,
            dropped: shared.dropped,
            reason: shared.reason,
          });
        } catch {
          // A failing report never fails the turn.
        }
        return option;
      };
      if (opts.testApi !== undefined && testApi === undefined) {
        console.error("[server] agent claude: test api ignored (not loopback)");
      }
      const claude =
        testApi !== undefined
          ? makeClaudeAdapter({ ...agentChildHooks, endProcessTree: endThreadTree, testApi, onCredentialSource, sharedMcpServers })
          : scriptedAgentDir === undefined
            ? // Every `claude` child goes into `<dataDir>/agent-pids` (opened and swept at boot).
              makeClaudeAdapter({ ...agentChildHooks, endProcessTree: endThreadTree, onCredentialSource, sharedMcpServers })
            : // E2E only: SDK-frame fixtures replay raw SDK messages through the Claude mapping;
              // `echoOptions` runs the adapter's real option code with a capturing `query()`.
              makeScriptedAdapter(scriptedAgentDir, {
                sdkReplay: (ctx, frames) =>
                  replaySdkFrames(ctx, frames, { onCredentialSource, sharedMcpServers }),
                accountRecipe: claudeAccountRecipe,
              });
      const mode =
        testApi !== undefined ? "sdk (test api)" : scriptedAgentDir === undefined ? "sdk" : "scripted";
      console.error(`[server] agent claude: ${mode}`);
      // Codex: the real `codex app-server`, or (E2E) the scripted agent under Codex's name, so a
      // Codex chat or card replays the same fixtures. Its children go into `agent-pids` as Claude's.
      let apiKeySource: ((account: AccountContext) => Promise<string | null>) | undefined;
      const codex =
        scriptedAgentDir === undefined
          ? makeCodexAdapter({
              ...agentChildHooks,
              endProcessTree: endThreadTree,
              apiKey: (account) => apiKeySource?.(account) ?? Promise.resolve(null),
            })
          : makeScriptedAdapter(scriptedAgentDir, {
              info: { ...CODEX_INFO, scripted: true },
              accountRecipe: codexAccountRecipe,
            });
      const adapters: Record<AgentId, AgentAdapter> = { claude, codex };
      return AgentRegistry.of({
        get: (id) => adapters[id],
        list: () => Object.values(adapters).map((adapter) => adapter.info),
        testApiMode: testApi !== undefined,
        takeCredentialWarning: (turnId) => {
          const warning = warnings.get(turnId);
          warnings.delete(turnId);
          return warning;
        },
        onMcpShare: (listener) => {
          mcpShareListener = listener;
        },
        setApiKeySource: (source) => {
          apiKeySource = source;
        },
      });
    }),
  );
