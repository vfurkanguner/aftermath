import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { useWorkspace } from "@/data/store";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const COLUMN_WIDTH = "max-w-[768px]";
const NO_PROJECT_HINT = "Add a project to start";
const NO_CHAT_HINT = "Start a chat in a project";

export function EmptyThread() {
  const hasProjects = (useWorkspace()?.projects.length ?? 0) > 0;
  return (
    <div data-testid="empty-thread" className="flex h-full min-h-0 w-full flex-1 flex-col items-center">
      <div className="flex flex-1 items-center justify-center">
        <h1 className="text-[28px] font-medium tracking-tight text-text">What should we build?</h1>
      </div>
      <div className={`w-full ${COLUMN_WIDTH} px-6 pb-6`}>
        <div data-testid="composer">
          <PromptInput
            onSubmit={() => {}}
            className="rounded-2xl border border-border bg-surface shadow-none [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
          >
            <PromptInputBody>
              <PromptInputTextarea placeholder="Ask Aftermath to build something…" />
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
