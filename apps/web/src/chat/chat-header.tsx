import type { AgentInfo, PermissionMode, ProjectHead } from "@aftermath/contracts";
import { Badge } from "@/components/ui/badge";
import { useProjectHead } from "@/data/project-head";

export const MODE_LABEL: Record<PermissionMode, string> = { auto: "Auto", ask: "Ask" };

const FOLDER_MISSING = "Folder missing";

const branchLabel = (head: ProjectHead | null): string | null => {
  if (head === null) return null;
  if (head.state === "branch") return head.name;
  if (head.state === "detached") return `detached @${head.sha}`;
  return null;
};

/** The thin per-chat top bar: project, branch, agent · model, mode. */
export function ChatHeader({
  projectId,
  threadId,
  running,
  projectName,
  agent,
  modelId,
  mode,
}: {
  projectId: string;
  threadId: string | null;
  running: boolean;
  projectName: string;
  agent: AgentInfo | undefined;
  modelId: string;
  mode: PermissionMode;
}) {
  // The thread's status is the refresh key: the branch re-reads when each turn ends.
  const head = useProjectHead(projectId, `${threadId ?? ""}:${running}`);
  const branch = branchLabel(head);
  const modelLabel = agent?.models.find((m) => m.id === modelId)?.label ?? modelId;
  return (
    <header
      data-testid="chat-header"
      className="flex h-9 shrink-0 items-center gap-2 px-4 text-[13px] text-text-muted"
    >
      <span data-testid="chat-project" className="truncate text-text">
        {projectName}
      </span>
      {branch !== null ? (
        <span data-testid="chat-branch" className="truncate">
          {branch}
        </span>
      ) : null}
      {head?.state === "missing" ? (
        <span data-testid="chat-folder-missing" className="shrink-0 text-danger">
          {FOLDER_MISSING}
        </span>
      ) : null}
      <span aria-hidden>·</span>
      <span data-testid="chat-agent" className="truncate">
        {`${agent?.label ?? "Agent"} · ${modelLabel}`}
      </span>
      <Badge data-testid="chat-mode-badge" variant="secondary" className="ml-auto rounded-full">
        {MODE_LABEL[mode]}
      </Badge>
    </header>
  );
}
