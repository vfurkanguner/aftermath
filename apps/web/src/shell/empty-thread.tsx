import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Illustration } from "@/components/ui/illustration";
import { useHasProjects, useWorkspace } from "@/data/store";
import { activeProjectId, addProjectAndOpen, openDraft } from "@/dock/dock-store";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const COLUMN_WIDTH = "max-w-[768px]";
const NO_PROJECT_HINT = "Add a project to start";
const NO_CHAT_HINT = "Start a chat in a project";
const NO_CHAT_LINE = "Start a chat and tell an agent what to work on.";
const NO_PROJECT_LINE = "Add a project first: a git repository on this Mac.";
const NEW_CHAT = "New chat";
const ADD_PROJECT = "Add a project";

export function EmptyThread() {
  const hasProjects = useHasProjects();
  const workspace = useWorkspace();
  // As the sidebar's New chat: a draft in the active (else first) project.
  const newChat = () => {
    const projectId = activeProjectId() ?? workspace?.projects[0]?.project.id;
    if (projectId === undefined) void addProjectAndOpen(true);
    else openDraft(projectId, { focusComposer: true });
  };
  return (
    <div
      data-testid="empty-thread"
      className="flex h-full min-h-0 w-full flex-1 flex-col items-center"
    >
      {/* UI 9: no chat open. The no-chats illustration, the question, one line on what to do,
          and the button that does it (a new chat, or a project first). */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden px-6 text-center">
        <Illustration data-testid="empty-thread-illustration" name="emptyChats" size="md" />
        <h2 className="text-[28px] font-medium tracking-tight text-text">What should we build?</h2>
        <p className="text-ui-base text-text-muted">{hasProjects ? NO_CHAT_LINE : NO_PROJECT_LINE}</p>
        <Button data-testid="empty-thread-action" variant="secondary" size="sm" onClick={hasProjects ? newChat : () => void addProjectAndOpen(true)}>
          <Icon name={hasProjects ? "add" : "folderAdd"} size="sm" />
          {hasProjects ? NEW_CHAT : ADD_PROJECT}
        </Button>
      </div>
      <div className={`w-full ${COLUMN_WIDTH} px-6 pb-6`}>
        <div data-testid="composer">
          <PromptInput
            onSubmit={() => {}}
            className="rounded-2xl border border-border bg-surface shadow-none [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
          >
            <PromptInputBody>
              <PromptInputTextarea placeholder="Message Claude" />
            </PromptInputBody>
            <PromptInputFooter>
              <PromptInputTools />
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <PromptInputSubmit
                      data-testid="composer-send"
                      disabled
                      className="rounded-full bg-accent text-accent-foreground"
                    />
                  </span>
                </TooltipTrigger>
                <TooltipContent>{hasProjects ? NO_CHAT_HINT : NO_PROJECT_HINT}</TooltipContent>
              </Tooltip>
            </PromptInputFooter>
          </PromptInput>
        </div>
      </div>
    </div>
  );
}
