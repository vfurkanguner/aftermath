import type { Bot } from "@aftermath/contracts";
import { lastEffortFor, newChatAgentOf, useAgents, useNewChatAgent } from "@/data/store";
import { askBot, type Said, timezone } from "./bots-store";

/** Makes a bot in a project, on the agent a new chat would take; null while the agents are not known yet. */
export const useMakeBot = (): ((projectId: string) => Promise<Said<Bot>>) | null => {
  const agent = newChatAgentOf(useAgents(), useNewChatAgent());
  if (agent === undefined) return null;
  return (projectId) => {
    const model = agent.models[0]?.id ?? "default";
    const last = lastEffortFor(agent.id, model);
    const effort = agent.models[0]?.efforts?.find((e) => e === last);
    return askBot((c) => c.CreateBot({ projectId, agent: agent.id, model, timezone: timezone(), ...(effort === undefined ? {} : { effort }) }));
  };
};
