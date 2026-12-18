import {
  type AgentId,
  BOARD_DEFAULT_ACCOUNT_KEY_PREFIX,
  BOARD_DEFAULT_AGENT_KEY_PREFIX,
  BOARD_REVIEW_AGENT_KEY_PREFIX,
  type BoardAgentSettings,
  REVIEW_AGENT_DEFAULT,
  REVIEW_AGENT_MODES,
  type ReviewAgentMode,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * Codex as a second agent: a project's board agents (`BoardAgentSettings`). The default agent of
 * a new card, and whether a review runs on the card's own agent or the other one.
 */

/** A stored value that is not a registered agent (or none): the first registered one. */
export const parseDefaultAgent = (raw: string | undefined, registered: ReadonlyArray<AgentId>): AgentId =>
  registered.find((id) => id === raw) ?? registered[0] ?? "claude";

export const parseReviewAgent = (raw: string | undefined): ReviewAgentMode =>
  (REVIEW_AGENT_MODES as ReadonlyArray<string>).includes(raw ?? "") ? (raw as ReviewAgentMode) : REVIEW_AGENT_DEFAULT;

/**
 * The agent a review of a `cardAgent` card runs on: its own (`same`), or the first other
 * registered agent (`other`); its own when there is no other.
 */
export const reviewAgentFor = (cardAgent: AgentId, mode: ReviewAgentMode, registered: ReadonlyArray<AgentId>): AgentId =>
  mode === "other" ? (registered.find((id) => id !== cardAgent) ?? cardAgent) : cardAgent;

const text = (prefix: string, projectId: string) =>
  Effect.map(Settings.get(projectKey(prefix, projectId)), Option.getOrUndefined);

/** The project's settings as runs read them. Needs the SQL client. */
export const readBoardAgents = (projectId: string, registered: ReadonlyArray<AgentId>) =>
  Effect.gen(function* () {
    return {
      defaultAgent: parseDefaultAgent(yield* text(BOARD_DEFAULT_AGENT_KEY_PREFIX, projectId), registered),
      reviewAgent: parseReviewAgent(yield* text(BOARD_REVIEW_AGENT_KEY_PREFIX, projectId)),
      // UI v3 P8a: the board's default account, as stored (the caller resolves it per card).
      defaultAccountId: (yield* text(BOARD_DEFAULT_ACCOUNT_KEY_PREFIX, projectId)) ?? null,
    } satisfies BoardAgentSettings;
  });

/** Writes the fields given (the caller has checked the agent is registered). */
export const writeBoardAgents = (projectId: string, p: Partial<BoardAgentSettings>) =>
  Effect.gen(function* () {
    if (p.defaultAgent !== undefined) yield* Settings.set(projectKey(BOARD_DEFAULT_AGENT_KEY_PREFIX, projectId), p.defaultAgent);
    if (p.reviewAgent !== undefined) yield* Settings.set(projectKey(BOARD_REVIEW_AGENT_KEY_PREFIX, projectId), p.reviewAgent);
    if (p.defaultAccountId === null) yield* Settings.remove(projectKey(BOARD_DEFAULT_ACCOUNT_KEY_PREFIX, projectId));
    else if (p.defaultAccountId !== undefined) yield* Settings.set(projectKey(BOARD_DEFAULT_ACCOUNT_KEY_PREFIX, projectId), p.defaultAccountId);
  });

/**
 * UI v3 P8a: the account a new card of `agent` gets when it names none: the board's default when
 * it is of that kind (`kindOf` says; undefined: unknown or removed), else none (the settings'
 * default of the kind, by the caller).
 */
export const boardDefaultAccountFor = (
  stored: string | null | undefined,
  agent: AgentId,
  kindOf: (accountId: string) => AgentId | undefined,
): string | undefined => (stored === null || stored === undefined || kindOf(stored) !== agent ? undefined : stored);
