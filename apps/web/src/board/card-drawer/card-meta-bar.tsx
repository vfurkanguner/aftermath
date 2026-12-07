import { type AgentInfo, BOARD_COLUMN_LABELS, type BoardCard, type BoardColumn } from "@aftermath/contracts";
import {
  Activity,
  Bot,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Eye,
  FlaskConical,
  GitMerge,
  Inbox,
  KanbanSquare,
  Link2,
  type LucideIcon,
} from "lucide-react";
import { AgentMark } from "@/components/agent-mark";
import type { RunLampState } from "@/components/run-lamp";
import { BADGE_LAMP, badgeText, failedTone } from "../badge-view";
import { MERGE_LAMP, mergeBadgeText, mergeTone } from "../merge-view";
import { FieldList, FieldRow } from "../ui/field-row";
import { MetaBadge, type MetaTone } from "../ui/meta-badge";

/** Each column's mark: the same one wherever a column is named in the board. */
export const COLUMN_ICON: Readonly<Record<BoardColumn, LucideIcon>> = {
  backlog: Inbox,
  todo: CircleDashed,
  in_progress: CircleDot,
  review: Eye,
  test: FlaskConical,
  merge: GitMerge,
  done: CircleCheck,
};

export interface MetaState {
  readonly text: string;
  readonly lamp: RunLampState;
  readonly tone: MetaTone;
  /** The full words on hover. */
  readonly title?: string;
}

export interface CardMetaBarProps {
  readonly column: BoardColumn;
  /** The run badge; null when the card is at rest. */
  readonly status: MetaState | null;
  readonly agentKind: BoardCard["agent"];
  readonly agentLabel: string;
  readonly modelLabel: string;
  readonly dependencyCount: number;
  /** Where the card stands in the merge queue; null when it never entered it. */
  readonly merge: MetaState | null;
}

const IDLE = "Idle";
const NO_DEPENDENCIES = "None";
const dependencyText = (n: number): string => `${n} card${n === 1 ? "" : "s"}`;

/** The meta bar's words for one card: the board's own badge, merge and label wording. */
export const cardMetaOf = (card: BoardCard, agents: readonly AgentInfo[]): CardMetaBarProps => {
  const agent = agents.find((a) => a.id === card.agent);
  const model = agent?.models.find((m) => m.id === card.model);
  const merge = card.merge;
  return {
    column: card.column,
    status:
      card.badge === null
        ? null
        : {
            text: badgeText({
              badge: card.badge,
              queuePosition: card.queuePosition,
              liveKind: card.liveKind,
              testing: card.column === "test",
            }),
            lamp: BADGE_LAMP[card.badge],
            tone: failedTone(card.badge) ? "danger" : null,
          },
    agentKind: card.agent,
    agentLabel: agent?.label ?? card.agent,
    modelLabel: model?.label ?? card.model,
    dependencyCount: card.dependsOn.length,
    merge:
      merge === null
        ? null
        : {
            text: mergeBadgeText(merge, card.column),
            lamp: MERGE_LAMP[merge.state],
            tone: mergeTone(merge),
            title: merge.reason ?? undefined,
          },
  };
};

/** The card's properties under its title: column, run state, agent and model, dependencies, merge. */
export function CardMetaBar({
  column,
  status,
  agentKind,
  agentLabel,
  modelLabel,
  dependencyCount,
  merge,
}: CardMetaBarProps) {
  return (
    <FieldList data-testid="drawer-meta">
      <FieldRow icon={KanbanSquare} label="Column">
        <MetaBadge icon={COLUMN_ICON[column]} data-testid="drawer-meta-column" data-state={column}>
          {BOARD_COLUMN_LABELS[column]}
        </MetaBadge>
      </FieldRow>
      <FieldRow icon={Activity} label="Status">
        {status === null ? (
          <MetaBadge data-testid="drawer-meta-status" className="text-text-muted">
            {IDLE}
          </MetaBadge>
        ) : (
          <MetaBadge lamp={status.lamp} tone={status.tone} title={status.title} data-testid="drawer-meta-status">
            {status.text}
          </MetaBadge>
        )}
      </FieldRow>
      <FieldRow icon={Bot} label="Agent">
        <span data-testid="drawer-meta-agent" className="inline-flex min-w-0 items-center gap-1.5 text-[12px] text-text">
          <AgentMark kind={agentKind === "claude" ? "claude" : "codex"} className="size-4 [&_svg]:size-3" />
          <span className="truncate">{agentLabel}</span>
          <span className="text-text-muted" aria-hidden="true">
            /
          </span>
          <span className="truncate text-text-muted">{modelLabel}</span>
        </span>
      </FieldRow>
      <FieldRow icon={Link2} label="Depends on">
        <MetaBadge
          data-testid="drawer-meta-depends"
          className={dependencyCount === 0 ? "text-text-muted" : undefined}
        >
          {dependencyCount === 0 ? NO_DEPENDENCIES : dependencyText(dependencyCount)}
        </MetaBadge>
      </FieldRow>
      {merge !== null ? (
        <FieldRow icon={GitMerge} label="Merge">
          <MetaBadge
            lamp={merge.lamp}
            tone={merge.tone}
            title={merge.title ?? merge.text}
            data-testid="drawer-meta-merge"
          >
            {merge.text}
          </MetaBadge>
        </FieldRow>
      ) : null}
    </FieldList>
  );
}
