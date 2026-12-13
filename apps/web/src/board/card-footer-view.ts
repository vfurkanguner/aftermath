/*
 * Shared board (UI v2): what a card's footer says, as text. Pure.
 */

const AGENT_NAME: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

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

/** The name an owner goes by on a card: the first word of the account's name ("Furkan Güner" → "Furkan"; an email by its local part). */
export const ownerFirstName = (owner: string): string => {
  const name = owner.replace(/@.*$/, "").trim();
  return name.split(/\s+/)[0] || owner;
};

/** The footer's reference: a tracker card's issue key ("ENG-412"), else the card's branch; null: neither. */
export const cardRefText = (card: { readonly issueKey?: string; readonly branch: string | null }): string | null =>
  card.issueKey !== undefined && card.issueKey !== "" ? card.issueKey : card.branch;

export const pullRequestLabel = (n: number): string => `Pull request #${n} open`;
