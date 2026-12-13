import { type Account, accountLabel, type AgentInfo, type BoardCard, type PermissionMode } from "@aftermath/contracts";
import type { ReactNode } from "react";
import { MODE_LABEL } from "@/chat/chat-header";
import { AccountAvatar, AgentMark } from "@/components/agent-mark";
import { Icon, type IconName } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DetailRow } from "./detail-row";

export interface AgentPatch {
  readonly agent?: AgentInfo["id"];
  readonly model?: string;
  readonly permissionMode?: PermissionMode;
  readonly accountId?: string;
}

export interface AgentRowsProps {
  readonly card: Pick<BoardCard, "agent" | "model" | "accountId" | "permissionMode" | "threadId">;
  readonly agents: readonly AgentInfo[];
  /** Every account; the ones of the card's agent kind are offered. `null` while loading. */
  readonly accounts: ReadonlyArray<Account> | null;
  readonly onChange: (patch: AgentPatch) => void;
}

const LOCKED = "Locked after the first run";
const ACCOUNT_LOCKED = "Locked: the card's chat has started";
const REMOVED_ACCOUNT = "Removed account";
const MODES: readonly PermissionMode[] = ["auto", "ask"];
const MODE_ICON: Readonly<Partial<Record<PermissionMode, IconName>>> = { auto: "auto", ask: "ask" };

/** A compact trigger at the body size, a leading mark that says what is being picked. */
const TRIGGER = "h-8 w-full gap-2 px-2.5 text-ui-base data-[size=sm]:h-8";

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
  title: string | undefined;
  testId: string;
  label: string;
  value: string;
  disabled: boolean;
  onValueChange: (v: string) => void;
  lead: ReactNode;
  children: ReactNode;
}) {
  return (
    <span title={title} className="min-w-0 flex-1 basis-32">
      <Select value={value} disabled={disabled} onValueChange={onValueChange}>
        <SelectTrigger data-testid={testId} aria-label={label} size="sm" className={TRIGGER}>
          {lead}
          <span className="min-w-0 flex-1 truncate text-left">
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent>{children}</SelectContent>
      </Select>
    </span>
  );
}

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
  const agentName = agent?.label ?? card.agent;
  const model = agent?.models.find((m) => m.id === card.model)?.label ?? card.model;
  const account = (accounts ?? []).find((a) => a.id === card.accountId);
  const owner = account !== undefined ? accountLabel(account) : null;
  const text = `${owner !== null ? `${agentName} for ${owner}` : agentName} · ${model}`;
  return (
    <span data-testid="drawer-agent-owner" title={text} className="inline-flex min-w-0 items-center gap-1.5 text-ui-sm text-text-muted">
      <span className="flex shrink-0 items-center">
        <AgentMark kind={card.agent === "claude" ? "claude" : "codex"} className="size-5.5 ring-2 ring-surface [&_svg]:size-3.5" />
        {owner !== null ? (
          <AccountAvatar name={owner} seed={card.accountId} className="-ml-1.5 size-4.5 ring-2 ring-surface" />
        ) : null}
      </span>
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}

/**
 * The card's agent and model, account and permission mode, as detail rows: fixed once its chat
 * has started (the rows say so).
 */
export function AgentRows({ card, agents, accounts, onChange }: AgentRowsProps) {
  const locked = card.threadId !== null;
  const ofKind = (accounts ?? []).filter((a) => a.kind === card.agent);
  const agent = agents.find((a) => a.id === card.agent);
  const models = agent?.models ?? [];
  const account = ofKind.find((a) => a.id === card.accountId);
  const accountName = account !== undefined ? accountLabel(account) : REMOVED_ACCOUNT;
  const lockedHint = locked ? (
    <span className="inline-flex items-center gap-1" title={LOCKED}>
      <Icon name="lock" size="sm" aria-hidden="true" />
      Locked
    </span>
  ) : undefined;
  return (
    <>
      <DetailRow icon="agent" label="Agent" hint={lockedHint} data-testid="drawer-meta-agent">
        <Picker
          title={locked ? LOCKED : undefined}
          testId="drawer-agent"
          label="Agent"
          value={card.agent}
          disabled={locked}
          onValueChange={(v) => {
            const next = agents.find((a) => a.id === v);
            onChange({ agent: v as AgentInfo["id"], model: next?.models[0]?.id ?? card.model });
          }}
          lead={<AgentMark kind={card.agent === "claude" ? "claude" : "codex"} className="size-4 [&_svg]:size-3" />}
        >
          {agents.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {a.label}
            </SelectItem>
          ))}
          {agent === undefined ? <SelectItem value={card.agent}>{card.agent}</SelectItem> : null}
        </Picker>
        <Picker
          title={locked ? LOCKED : undefined}
          testId="drawer-model"
          label="Model"
          value={card.model}
          disabled={locked}
          onValueChange={(v) => onChange({ model: v })}
          lead={<Icon name="model" size="sm" className="text-text-muted" aria-hidden="true" />}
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
        icon="account"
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
          title={locked ? ACCOUNT_LOCKED : undefined}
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
      <DetailRow icon="trusted" label="Permissions">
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
