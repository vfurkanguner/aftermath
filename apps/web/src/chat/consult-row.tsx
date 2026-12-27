import type { AgentId } from "@aftermath/contracts";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { useAgents, useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { TextOnlyImage } from "@/media/agent-media";
import { useArrival } from "@/motion/arrivals";
import { type Consult, consultOf } from "./consult";
import { LiveTime } from "./live-time";
import { StepTrigger } from "./step-row";
import { spentTime, stepTime, type ToolPart } from "./steps";
import { ThreadToken } from "./token";

/*
 * One agent asking another, as one line: the two logos (a dot runs between them until the answer
 * comes), who was asked and what. It opens to the question and the answer.
 */

/** The agent whose turn is drawn: the one that asks. */
export const TurnAgentContext = createContext<AgentId>("claude");

const answerParts = { img: TextOnlyImage };

function Logo({ agent, size = "md", className }: { agent: AgentId | null; size?: "sm" | "md"; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex shrink-0 items-center justify-center rounded-full bg-s3-fill shadow-hairline", size === "md" ? "size-7" : "size-6", className)}>
      {agent === null ? <span className="text-ui-sm text-text-muted">?</span> : <BrandLogo id={agentLogoId(agent)} size="sm" />}
    </span>
  );
}

/** The two that talk. */
export function AgentPair({ from, to, state }: { from: AgentId; to: AgentId | null; state?: Consult["state"] }) {
  const failed = state === "late" || state === "failed" || state === "denied";
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center">
      <Logo agent={from} />
      <span className="am-pair" data-state={state === "asking" ? "live" : failed ? "broken" : undefined} />
      <Logo agent={to} className={failed ? "opacity-45" : undefined} />
    </span>
  );
}

interface Asked extends Consult {
  readonly name: string;
  readonly title: string | null;
}

/** The call with its names: a thread's own, else the agent's. */
const useAsked = (part: ToolPart, turnOpen: boolean): Asked | null => {
  const said = consultOf(part);
  const thread = useThreadMeta(said?.threadId ?? null);
  const agents = useAgents();
  if (said === null) return null;
  const agent = said.agent ?? thread?.agent ?? null;
  return {
    ...said,
    state: said.state === "asking" && !turnOpen ? "failed" : said.state,
    agent,
    name: agent === null ? "another agent" : (agents.find((a) => a.id === agent)?.label ?? agent),
    title: said.threadId === null ? null : (thread?.title ?? said.threadTitle ?? "another thread"),
  };
};

const FAILED: Readonly<Record<"late" | "denied" | "failed", string>> = { late: "did not answer in time", denied: "was not asked", failed: "could not answer" };

/** The question and the answer. `why`: what cut a partial answer short, when known. */
export function Exchange({ asked, from, scopeId, why }: { asked: Pick<Consult, "agent" | "question" | "answer" | "partial">; from: AgentId; scopeId: string; why?: string | undefined }) {
  return (
    <div data-testid="consult-exchange" className="mb-2 flex flex-col gap-3.5 rounded-xl bg-text/4 p-3.5 text-ui-base">
      <div className="flex min-w-0 gap-3">
        <Logo agent={from} size="sm" />
        <p className="min-w-0 flex-1 pt-0.5 break-words whitespace-pre-wrap text-text-muted">{asked.question}</p>
      </div>
      {asked.answer === null ? null : (
        <div className="flex min-w-0 gap-3">
          <Logo agent={asked.agent} size="sm" />
          <div className="min-w-0 flex-1 pt-0.5 text-text">
            <RichMarkdown text={asked.answer} scopeId={scopeId} streaming={false} holdDiagrams={false} variant="reasoning" components={answerParts} />
            {asked.partial ? <p className="pt-1.5 text-ui-sm text-status-waiting">{why === undefined ? "It stopped before the end" : `It stopped before the end: ${why}`}</p> : null}
          </div>
        </div>
      )}
    </div>
  );
}

/** Rows the owner opened, by call (a virtualised turn remounts and keeps the choice). */
const openRows = new Set<string>();
export const useOpen = (id: string): readonly [boolean, (next: boolean) => void] => {
  const [open, setOpen] = useState(() => openRows.has(id));
  return [
    open,
    (next) => {
      if (next) openRows.add(id);
      else openRows.delete(id);
      setOpen(next);
    },
  ];
};

const timeOf = (part: ToolPart, asked: Asked): ReactNode =>
  asked.state === "asking" ? <LiveTime id={`step:${part.toolCallId}`} from={part.at} /> : asked.durationMs === null ? stepTime([part]) : spentTime(asked.durationMs);

export function ConsultRow({ part, turnOpen }: { part: ToolPart; turnOpen: boolean }) {
  const from = useContext(TurnAgentContext);
  const asked = useAsked(part, turnOpen);
  const [open, setOpen] = useOpen(part.toolCallId);
  const row = useRef<HTMLDivElement>(null);
  useArrival(part.toolCallId, row);
  if (asked === null) return null;
  const failed = asked.state === "late" || asked.state === "denied" || asked.state === "failed" ? FAILED[asked.state] : null;
  const who = asked.title === null ? <b className="shrink-0 font-medium">{asked.name}</b> : <ThreadToken title={asked.title} agent={asked.agent ?? undefined} />;
  return (
    <Collapsible ref={row} open={open} onOpenChange={setOpen} data-rail="step" data-testid="consult-row" data-state={asked.state} className="not-prose flex w-full min-w-0 flex-col">
      <StepTrigger
        glyph={<AgentPair from={from} to={asked.agent} state={asked.state} />}
        words={
          failed === null ? (
            <>
              <span className="shrink-0 text-text-muted">{asked.state === "asking" ? "Asking" : "Asked"}</span> {who}{" "}
              {open ? null : <span className="min-w-0 shrink-[999] truncate text-text-muted">{asked.question}</span>}
            </>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 text-status-waiting">
              {who} <span className="truncate">{failed}</span>
            </span>
          )
        }
        time={timeOf(part, asked)}
      />
      <CollapsibleContent>
        <Exchange asked={asked} from={from} scopeId={part.toolCallId} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ConsultBranch({ part, turnOpen }: { part: ToolPart; turnOpen: boolean }) {
  const from = useContext(TurnAgentContext);
  const asked = useAsked(part, turnOpen);
  const [open, setOpen] = useOpen(part.toolCallId);
  if (asked === null) return null;
  const failed = asked.state === "late" || asked.state === "denied" || asked.state === "failed" ? FAILED[asked.state] : null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="consult-row" data-state={asked.state} className="am-branch relative ml-10.5 min-w-0">
      <CollapsibleTrigger className="-mx-2 flex w-[calc(100%+var(--spacing)*4)] min-w-0 items-start gap-3 rounded-lg px-2 py-2 text-left text-ui-base outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring">
        <Logo agent={asked.agent} size="sm" />
        <span className="flex min-w-0 flex-1 flex-col pt-0.5">
          <span className="truncate font-medium text-text">{asked.title ?? asked.name}</span>
          {open ? null : asked.state === "asking" ? (
            <span className="flex items-center gap-1.5 text-status-running">
              <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-2.75" />
              Waiting for an answer
            </span>
          ) : (
            <span className={cn("truncate", failed === null ? "text-text-muted" : "text-status-waiting")}>{failed ?? asked.answer?.trim().split("\n")[0]}</span>
          )}
        </span>
        <span className="shrink-0 pt-0.5 text-ui-sm text-text-muted tabular-nums">{timeOf(part, asked)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Exchange asked={asked} from={from} scopeId={part.toolCallId} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Several asked at once: one heading, a branch each. */
export function ConsultGroup({ parts, turnOpen }: { parts: readonly ToolPart[]; turnOpen: boolean }) {
  const from = useContext(TurnAgentContext);
  const asking = turnOpen && parts.some((p) => p.output === null);
  return (
    <div data-rail="step" data-testid="consult-group" className="not-prose flex w-full min-w-0 flex-col">
      <div className="flex h-11.5 items-center gap-3.5 text-ui-md text-text-muted">
        <Logo agent={from} />
        {`${asking ? "Asking" : "Asked"} ${parts.length} agents`}
      </div>
      {parts.map((p) => (
        <ConsultBranch key={p.toolCallId} part={p} turnOpen={turnOpen} />
      ))}
    </div>
  );
}
