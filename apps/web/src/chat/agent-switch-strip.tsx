import type { AgentInfo } from "@aftermath/contracts";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { modelLabelOf } from "./composer-controls";

interface Side {
  readonly agent: AgentInfo["id"];
  readonly model: string;
}

/**
 * Over the composer while another agent (or model) is picked and not there yet: when it takes over,
 * and the ways to change that.
 */
export function AgentSwitchStrip({
  agents,
  from,
  to,
  whenDone,
  onStop,
  onKeep,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly from: Side;
  readonly to: Side;
  /** A turn runs, and the switch waits for its end. */
  readonly whenDone: boolean;
  readonly onStop: () => void;
  readonly onKeep: () => void;
}) {
  const agentOf = (side: Side) => agents.find((a) => a.id === side.agent);
  const agentName = (side: Side) => agentOf(side)?.label ?? side.agent;
  // Two models of one agent go by their own names.
  const name = (side: Side) => (from.agent === to.agent ? modelLabelOf(agentOf(side), side.model) : agentName(side));
  return (
    <div data-testid="agent-switch-pending" role="status" className="mb-2 flex min-h-10.5 items-center gap-2 rounded-card border border-sidebar-line bg-surface pr-2 pl-3.5 text-ui-base text-text">
      <AgentMark kind={to.agent} className="size-4.5 bg-transparent [&_svg]:size-4.5" />
      <span className="min-w-0 flex-1 truncate">{`${name(to)} takes over ${whenDone ? `when ${agentName(from)} finishes` : "with your next message"}`}</span>
      {whenDone ? (
        <Button type="button" variant="quiet" size="sm" data-testid="agent-switch-now" onClick={onStop}>
          Stop and switch now
        </Button>
      ) : null}
      <Button type="button" variant="quiet" size="sm" data-testid="agent-switch-undo" onClick={onKeep}>
        {`Keep ${name(from)}`}
      </Button>
    </div>
  );
}
