import {
  type Account,
  accountLabel,
  type AgentInfo,
  type BoardCard,
  createdByCopy,
  type PermissionMode,
} from "@aftermath/contracts";
import type { ReactNode } from "react";
import { MODE_LABEL } from "@/chat/chat-header";
import { AccountAvatar, AgentMark } from "@/components/agent-mark";
import { Icon, type IconName } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useThreadMeta } from "@/data/store";
import { machineText } from "./agent-view";
import { DETAIL_TRIGGER, DETAIL_TRIGGER_BOX, DetailRow, pickerTitle } from "./detail-row";

export interface AgentPatch {
  readonly agent?: AgentInfo["id"];
  readonly model?: string;
  readonly permissionMode?: PermissionMode;
  readonly accountId?: string;
}

export interface AgentRowsProps {
  readonly card: Pick<BoardCard, "agent" | "model" | "accountId" | "permissionMode" | "threadId" | "createdBy">;
  readonly agents: readonly AgentInfo[];
  /** Every account; the ones of the card's agent kind are offered. `null` while loading. */
  readonly accounts: ReadonlyArray<Account> | null;
  readonly onChange: (patch: AgentPatch) => void;
}

const LOCKED = "Locked after the first run";
const ACCOUNT_LOCKED = "Locked: the card's chat has started";
const REMOVED_ACCOUNT = "Removed account";
/** A local board's cards are the owner's (UI v2: the drawer names the owner and the machine). */
const OWNER = "You";
const MODES: readonly PermissionMode[] = ["auto", "ask"];
const MODE_ICON: Readonly<Partial<Record<PermissionMode, IconName>>> = { auto: "auto", ask: "ask" };

function Picker({
  title,
  testId,
  label,
  value,
  disabled,
  onValueChange,
  lead,
  children,
}: {
  title: string;
  testId: string;
  label: string;
  value: string;
  disabled: boolean;
  onValueChange: (v: string) => void;
  lead: ReactNode;
  children: ReactNode;
}) {
  return (
    <span title={title} className={DETAIL_TRIGGER_BOX}>
      <Select value={value} disabled={disabled} onValueChange={onValueChange}>
        <SelectTrigger data-testid={testId} aria-label={label} size="sm" className={DETAIL_TRIGGER}>
          {lead}
          <span className="min-w-0 truncate text-left">
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent>{children}</SelectContent>
      </Select>
    </span>
  );
}

/** "Claude for Furkan" (the agent and the owner of the account it runs on), or the agent alone. */
export const agentForOwner = (
  card: Pick<BoardCard, "agent" | "accountId">,
  agents: readonly AgentInfo[],
  accounts: ReadonlyArray<Account> | null,
): string => {
  const agentName = agents.find((a) => a.id === card.agent)?.label ?? card.agent;
  const account = (accounts ?? []).find((a) => a.id === card.accountId);
  return account !== undefined ? `${agentName} for ${accountLabel(account)}` : agentName;
};

/**
 * Who works the card, on the header's status line: the agent's logo over its owner's avatar, then
 * "Claude for Furkan · Opus 5.5" (the account is the owner the agent runs for).
 */
export function AgentOwner({
  card,
  agents,
  accounts,
}: {
  readonly card: Pick<BoardCard, "agent" | "model" | "accountId">;
  readonly agents: readonly AgentInfo[];
  readonly accounts: ReadonlyArray<Account> | null;
}) {
  const agent = agents.find((a) => a.id === card.agent);
  const model = agent?.models.find((m) => m.id === card.model)?.label ?? card.model;
  const account = (accounts ?? []).find((a) => a.id === card.accountId);
  const owner = account !== undefined ? accountLabel(account) : null;
  const text = `${agentForOwner(card, agents, accounts)} · ${model}`;
  return (
    <span data-testid="drawer-agent-owner" title={text} className="inline-flex min-w-0 items-center gap-1.5 text-ui-sm text-text-muted">
      <span className="flex shrink-0 items-center">
        <AgentMark kind={card.agent} className="size-5.5 ring-2 ring-surface [&_svg]:size-3.5" />
        {owner !== null ? (
          <AccountAvatar name={owner} seed={card.accountId} className="-ml-1.5 size-4.5 ring-2 ring-surface" />
        ) : null}
      </span>
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}

/**
 * The card's agent, owner, model, account, machine and permission mode, as detail rows (UI v2
 * Overview order): agent, model and account are fixed once its chat has started (the rows say so).
 */
export function AgentRows({ card, agents, accounts, onChange }: AgentRowsProps) {
  const locked = card.threadId !== null;
  const move = useThreadMeta(card.threadId)?.move;
  const ofKind = (accounts ?? []).filter((a) => a.kind === card.agent);
  const agent = agents.find((a) => a.id === card.agent);
  const models = agent?.models ?? [];
  const account = ofKind.find((a) => a.id === card.accountId);
  const accountName = account !== undefined ? accountLabel(account) : REMOVED_ACCOUNT;
  const agentName = agent?.label ?? card.agent;
  const modelName = models.find((m) => m.id === card.model)?.label ?? card.model;
  const lockedHint = locked ? (
    <span className="inline-flex items-center gap-1" title={LOCKED}>
      <Icon name="lock" size="sm" aria-hidden="true" />
      Locked
    </span>
  ) : undefined;
  return (
    <>
      <DetailRow label="Agent" hint={lockedHint} data-testid="drawer-meta-agent">
        <Picker
          title={pickerTitle(agentName, locked ? LOCKED : null)}
          testId="drawer-agent"
          label="Agent"
          value={card.agent}
          disabled={locked}
          onValueChange={(v) => {
            const next = agents.find((a) => a.id === v);
            onChange({ agent: v as AgentInfo["id"], model: next?.models[0]?.id ?? card.model });
          }}
          lead={<AgentMark kind={card.agent} className="size-4 [&_svg]:size-3" />}
        >
          {agents.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {a.label}
            </SelectItem>
          ))}
          {agent === undefined ? <SelectItem value={card.agent}>{card.agent}</SelectItem> : null}
        </Picker>
      </DetailRow>
      <DetailRow
        label="Owner"
        hint={card.createdBy !== null ? <span data-testid="drawer-meta-created-by">{createdByCopy(card.createdBy)}</span> : undefined}
        data-testid="drawer-meta-owner"
      >
        <span className="truncate" title={OWNER}>{OWNER}</span>
      </DetailRow>
      <DetailRow label="Model" hint={lockedHint}>
        <Picker
          title={pickerTitle(modelName, locked ? LOCKED : null)}
          testId="drawer-model"
          label="Model"
          value={card.model}
          disabled={locked}
          onValueChange={(v) => onChange({ model: v })}
          lead={null}
        >
          {models.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.label}
            </SelectItem>
          ))}
          {models.some((m) => m.id === card.model) ? null : <SelectItem value={card.model}>{card.model}</SelectItem>}
        </Picker>
      </DetailRow>
      <DetailRow
        label="Account"
        hint={
          locked ? (
            <span data-testid="card-account-locked" className="sr-only">
              {ACCOUNT_LOCKED}
            </span>
          ) : undefined
        }
      >
        <Picker
          title={pickerTitle(accountName, locked ? ACCOUNT_LOCKED : null)}
          testId="card-account"
          label="Account"
          value={card.accountId}
          disabled={locked}
          onValueChange={(v) => onChange({ accountId: v })}
          lead={<AccountAvatar name={accountName} seed={card.accountId} className="size-4 text-ui-xs" />}
        >
          {ofKind.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {accountLabel(a)}
            </SelectItem>
          ))}
          {account === undefined ? <SelectItem value={card.accountId}>{REMOVED_ACCOUNT}</SelectItem> : null}
        </Picker>
      </DetailRow>
      <DetailRow label="Machine" data-testid="drawer-meta-machine">
        <Icon name="computer" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
        <span className="min-w-0 truncate" title={machineText(move)}>{machineText(move)}</span>
      </DetailRow>
      <DetailRow label="Permissions">
        <SegmentedControl
          data-testid="drawer-mode"
          data-value={card.permissionMode}
          aria-label="Permission mode"
          value={card.permissionMode}
          onValueChange={(mode) => {
            if (mode !== card.permissionMode) onChange({ permissionMode: mode as PermissionMode });
          }}
        >
          {MODES.map((mode) => {
            const modeIcon = MODE_ICON[mode];
            return (
              <SegmentedControlItem key={mode} value={mode} data-testid="drawer-mode-option" title={MODE_LABEL[mode]}>
                {modeIcon !== undefined ? <Icon name={modeIcon} size="sm" aria-hidden="true" /> : null}
                {MODE_LABEL[mode]}
              </SegmentedControlItem>
            );
          })}
        </SegmentedControl>
      </DetailRow>
    </>
  );
}
