import type { TurnView } from "@/data/thread-view";

/**
 * UI v3 (ChatSlack): what a turn names above its messages. The agent's label ("Claude Code · Opus
 * 5.5") when the agent or model differs from the last earlier turn that said one; the account's
 * label when the account differs from the last earlier turn that named one. Never on the first:
 * the header and the composer already say both.
 */
export const turnLabels = (turns: readonly TurnView[], index: number): { agent: boolean; account: boolean } => {
  const turn = turns[index]!;
  let agent = false;
  let account = false;
  if (turn.agent !== null) {
    for (let i = index - 1; i >= 0; i -= 1) {
      const prev = turns[i]!;
      if (prev.agent === null) continue;
      agent = prev.agent !== turn.agent || prev.model !== turn.model;
      break;
    }
  }
  if (turn.accountId !== null) {
    for (let i = index - 1; i >= 0; i -= 1) {
      const prev = turns[i]!;
      if (prev.accountId === null) continue;
      account = prev.accountId !== turn.accountId;
      break;
    }
  }
  return { agent, account };
};
