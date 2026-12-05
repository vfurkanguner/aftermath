import {
  AGENT_ENV_ALLOW_KEY_PREFIX,
  agentEnvAllowIssue,
  CardInvalid,
  formatAgentEnvAllow,
  parseAgentEnvAllow,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * C0 trust §2: a project's `agentEnvAllow` list (extra env names its sandboxed card and review
 * agents inherit). The chat service reads it at each turn's start; these back the settings RPCs.
 */

export const agentEnvAllowKey = (projectId: string): string => projectKey(AGENT_ENV_ALLOW_KEY_PREFIX, projectId);

/** The project's names as a turn would get them (none stored: none). Needs the SQL client. */
export const readAgentEnvAllow = (projectId: string) =>
  Effect.map(Settings.get(agentEnvAllowKey(projectId)), (stored) => parseAgentEnvAllow(Option.getOrUndefined(stored)));

/**
 * Replaces the list with the names in `raw`, stored in canonical form; no names deletes the row.
 * A token that is not an env name, or too many names, fails `CardInvalid("agent-env-allow")`
 * before anything is written. Returns the names now stored.
 */
export const writeAgentEnvAllow = (projectId: string, raw: string) =>
  Effect.gen(function* () {
    if (agentEnvAllowIssue(raw) !== null) return yield* Effect.fail(new CardInvalid({ reason: "agent-env-allow" }));
    const names = parseAgentEnvAllow(raw);
    yield* names.length === 0
      ? Settings.remove(agentEnvAllowKey(projectId))
      : Settings.set(agentEnvAllowKey(projectId), formatAgentEnvAllow(names));
    return names;
  });
