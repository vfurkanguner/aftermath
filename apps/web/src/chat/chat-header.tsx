import type { AgentInfo, PermissionMode } from "@aftermath/contracts";
import { Badge } from "@/components/ui/badge";

export const MODE_LABEL: Record<PermissionMode, string> = { auto: "Auto", ask: "Ask" };

export function ChatHeader({
  projectName,
  agent,
  modelId,
  mode,
}: {
  projectName: string;
  agent: AgentInfo | undefined;
  modelId: string;
  mode: PermissionMode;
}) {
  const modelLabel = agent?.models.find((m) => m.id === modelId)?.label ?? modelId;
  return (
    <header
      data-testid="chat-header"
      className="flex h-10 shrink-0 items-center gap-2 px-6 text-sm text-text-muted"
    >
      <span className="truncate text-text">{projectName}</span>
      <span aria-hidden>·</span>
      <span className="truncate">
        {agent?.label ?? "Agent"} {modelLabel}
      </span>
      <Badge data-testid="chat-mode-badge" variant="secondary" className="ml-auto rounded-full">
        {MODE_LABEL[mode]}
      </Badge>
    </header>
  );
}
