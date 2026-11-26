import { ArrowUpIcon } from "lucide-react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const COLUMN_WIDTH = "max-w-[768px]";
const SEND_DISABLED_HINT = "Agents arrive in phase 2";

export function EmptyThread() {
  return (
    <div data-testid="empty-thread" className="flex min-h-0 flex-1 flex-col items-center">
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
                    <button
                      type="button"
                      disabled
                      aria-label="Send"
                      className="inline-flex size-8 items-center justify-center rounded-full bg-accent text-accent-foreground opacity-50"
                    >
                      <ArrowUpIcon className="size-4" />
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{SEND_DISABLED_HINT}</TooltipContent>
              </Tooltip>
            </PromptInputFooter>
          </PromptInput>
        </div>
      </div>
    </div>
  );
}
