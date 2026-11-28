import {
  claudeAccountRecipe,
  isLoopbackTestApi,
  makeClaudeAdapter,
  replaySdkFrames,
  type CredentialSource,
  type TestApi,
} from "@aftermath/agent-claude";
import { makeScriptedAdapter } from "@aftermath/agent-scripted";
import type { AgentAdapter, AgentId, AgentInfo } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { agentChildHooks } from "./agent-pids.js";

/** At most this many turns' credential sources wait to be taken (oldest dropped first). */
const CREDENTIAL_SOURCES_MAX = 256;

/** The one seam that maps an agent id to its adapter (phase 7 adds Codex here). */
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
      if (opts.testApi !== undefined && testApi === undefined) {
        console.error("[server] agent claude: test api ignored (not loopback)");
      }
      const claude =
        testApi !== undefined
          ? makeClaudeAdapter({ ...agentChildHooks, testApi, onCredentialSource })
          : scriptedAgentDir === undefined
            ? // Every `claude` child goes into `<dataDir>/agent-pids` (opened and swept at boot).
              makeClaudeAdapter({ ...agentChildHooks, onCredentialSource })
            : // E2E only: SDK-frame fixtures replay raw SDK messages through the Claude mapping;
              // `echoOptions` runs the adapter's real option code with a capturing `query()`.
              makeScriptedAdapter(scriptedAgentDir, {
                sdkReplay: (ctx, frames) => replaySdkFrames(ctx, frames, { onCredentialSource }),
                accountRecipe: claudeAccountRecipe,
              });
      const mode =
        testApi !== undefined ? "sdk (test api)" : scriptedAgentDir === undefined ? "sdk" : "scripted";
      console.error(`[server] agent claude: ${mode}`);
      const adapters: Record<AgentId, AgentAdapter> = { claude };
      return AgentRegistry.of({
        get: (id) => adapters[id],
        list: () => Object.values(adapters).map((adapter) => adapter.info),
        testApiMode: testApi !== undefined,
        takeCredentialWarning: (turnId) => {
          const warning = warnings.get(turnId);
          warnings.delete(turnId);
          return warning;
        },
      });
    }),
  );
