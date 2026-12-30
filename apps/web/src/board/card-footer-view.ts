import { AGENT_NAMES } from "@aftermath/contracts";
/*
 * Shared board (UI v2): what a card's footer says, as text. Pure.
 */

const AGENT_NAME: Readonly<Record<string, string>> = { ...AGENT_NAMES, gemini: "Gemini" };

/** The agent by name ("Claude"; an unknown agent by its id). */
export const agentName = (agent: string): string => AGENT_NAME[agent] ?? agent;

/**
 * Who works on the card: "Claude for Furkan" (an agent for its owner), the agent alone while the
 * owner is unknown, or the person alone on a card no agent works. Empty: nobody.
 */
export const assigneeText = (agent: string | null, owner: string | null): string => {
  if (agent === null) return owner ?? "";
  return owner === null ? agentName(agent) : `${agentName(agent)} for ${ownerFirstName(owner)}`;
};

/**
 * The owner's name from the account its runs use: who is logged in on it (identity name, else
 * email). Null while that is unknown: the account's own stored name ("Claude (default)") names the
 * account, not a person, so it is never shown as the owner.
 */
export const ownerNameOf = (
  account: { readonly identity: { readonly name?: string | null; readonly email?: string | null } | null } | undefined,
): string | null => {
  const identity = account?.identity ?? null;
  if (identity === null) return null;
  if (typeof identity.name === "string" && identity.name.trim() !== "") return identity.name;
  if (typeof identity.email === "string" && identity.email.trim() !== "") return identity.email;
  return null;
};

/** The name an owner goes by on a card: the first word of the account's name ("Furkan Güner" → "Furkan"; an email by its local part). */
export const ownerFirstName = (owner: string): string => {
  const name = owner.replace(/@.*$/, "").trim();
  return name.split(/\s+/)[0] || owner;
};

/** The footer's reference: a tracker card's issue key ("ENG-412"), else the card's branch; null: neither. */
export const cardRefText = (card: { readonly issueKey?: string; readonly branch: string | null }): string | null =>
  card.issueKey !== undefined && card.issueKey !== "" ? card.issueKey : card.branch;

export const pullRequestLabel = (n: number): string => `Pull request #${n} open`;
