import { useState } from "react";
import { DEFAULT_MODEL_ID, isGeneralProject, newChatMode } from "@aftermath/contracts";
import type { DraftValues } from "@/chat/composer";
import { useAppSettings } from "@/data/accounts";
import { lastEffortFor, newChatAgentOf, useAgents, useNewChatAgent, useWorkspace } from "@/data/store";
import { activeProjectId, openThread } from "@/dock/dock-store";
import { HomeScreen } from "./home-screen";

/**
 * Home: what the dock shows with no chat open. The Home v2 screen every new chat shows
 * (`HomeScreen`); outside any dock panel, it keeps the composer's project and Worktree choices
 * itself and opens the chat its first message starts.
 */
export function EmptyThread() {
  const workspace = useWorkspace();
  const realProjectIds = (workspace?.projects ?? [])
    .filter(({ project }) => !isGeneralProject(project))
    .map(({ project }) => project.id);
  const agents = useAgents();
  // Approvals (Settings › Sandbox, onboarding's Preferences): the mode a new chat starts in.
  const startMode = newChatMode(useAppSettings()?.sandbox);
  const [chosenDraft, setDraft] = useState<DraftValues | null>(null);
  // The agent whose account was picked last (sidebar menu, a draft's picker), else the first.
  const firstAgent = newChatAgentOf(agents, useNewChatAgent());
  const draft: DraftValues = chosenDraft ?? {
    agent: firstAgent?.id ?? "claude",
    model: firstAgent?.models[0]?.id ?? DEFAULT_MODEL_ID,
    // AFT-642: the effort picked last on that model.
    effort: lastEffortFor(firstAgent?.id ?? "claude", firstAgent?.models[0]?.id ?? DEFAULT_MODEL_ID),
    mode: startMode,
    accountId: null,
  };
  // `undefined` = follow active/first project; `null` = user explicitly chose "No project" (daily chat).
  const [chosenProject, setChosenProject] = useState<string | null | undefined>(undefined);
  const activeId = activeProjectId();
  const activeRealId = activeId !== null && realProjectIds.includes(activeId) ? activeId : null;
  const projectId =
    chosenProject === null
      ? null
      : (chosenProject !== undefined && realProjectIds.includes(chosenProject) ? chosenProject : null) ??
        activeRealId ??
        realProjectIds[0] ??
        null;
  const [worktree, setWorktree] = useState(false);

  return (
    <HomeScreen
      testId="empty-thread"
      target={{
        kind: "draft",
        projectId,
        draft,
        onDraft: setDraft,
        worktree,
        onProject: (id) => {
          setChosenProject(id);
          // The toggle was for the project it was turned on in.
          setWorktree(false);
        },
        onWorktree: setWorktree,
        onThreadStarted: () => {},
        // Opened once the first send settled: a send that failed comes back in the thread's composer.
        onThreadCreated: (threadId, createdProjectId) => {
          openThread(threadId, createdProjectId);
        },
      }}
    />
  );
}
