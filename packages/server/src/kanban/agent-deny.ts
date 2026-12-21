import {
  AGENT_DENY_KEY_PREFIX,
  agentDenyIssue,
  CardInvalid,
  formatAgentDenyRules,
  parseAgentDenyRules,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * AFT-611: a project's own deny rules (`agentDeny.<projectId>`), added on every agent turn to the
 * built-in `HARNESS_DENY_RULES`. The chat service reads it at each turn's start; these back the
 * settings RPCs.
 */

export const agentDenyKey = (projectId: string): string => projectKey(AGENT_DENY_KEY_PREFIX, projectId);

/** The project's rules as a turn would get them (none stored: none). Needs the SQL client. */
export const readAgentDenyRules = (projectId: string) =>
  Effect.map(Settings.get(agentDenyKey(projectId)), (stored) => parseAgentDenyRules(Option.getOrUndefined(stored)));

/**
 * Replaces the list with the rules in `raw` (one per line), stored in canonical form; none deletes
 * the row. A line that is not a rule, or too many rules, fails `CardInvalid("agent-deny")` before
 * anything is written. Returns the rules now stored.
 */
export const writeAgentDenyRules = (projectId: string, raw: string) =>
  Effect.gen(function* () {
    if (agentDenyIssue(raw) !== null) return yield* Effect.fail(new CardInvalid({ reason: "agent-deny" }));
    const rules = parseAgentDenyRules(raw);
    yield* rules.length === 0
      ? Settings.remove(agentDenyKey(projectId))
      : Settings.set(agentDenyKey(projectId), formatAgentDenyRules(rules));
    return rules;
  });
