import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import type { PartView } from "@/data/thread-view";
import { toolSummary } from "./tool-summary";

type ToolPart = Extract<PartView, { kind: "tool" }>;
type RowState = "running" | "done" | "error";

const rowState = (part: ToolPart): RowState => {
  if (part.output === null) return "running";
  return part.isError ? "error" : "done";
};

const HEADER_STATE = {
  running: "input-available",
  done: "output-available",
  error: "output-error",
} as const;

export function ToolRow({ part }: { part: ToolPart }) {
  const state = rowState(part);
  return (
    <div data-testid="tool-row" data-state={state}>
      <Tool defaultOpen={false}>
        <ToolHeader
          type={`tool-${part.name}`}
          title={toolSummary(part.name, part.input, state !== "running")}
          state={HEADER_STATE[state]}
        />
        <ToolContent>
          <ToolInput input={part.input as never} />
          <ToolOutput
            output={state === "error" ? undefined : (part.output ?? undefined)}
            errorText={state === "error" ? (part.output ?? "Error") : undefined}
          />
        </ToolContent>
      </Tool>
    </div>
  );
}
