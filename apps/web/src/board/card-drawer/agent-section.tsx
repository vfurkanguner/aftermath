import { type Account, accountLabel, type AgentInfo, type BoardCard, type PermissionMode } from "@aftermath/contracts";
import type { ReactNode } from "react";
import { MODE_LABEL } from "@/chat/chat-header";
import { AccountAvatar, AgentMark } from "@/components/agent-mark";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { DrawerSection } from "./drawer-section";
import { Icon, type IconName } from "@/components/ui/icon";

export interface AgentPatch {
  readonly agent?: AgentInfo["id"];
  readonly model?: string;
  readonly permissionMode?: PermissionMode;
  readonly accountId?: string;
}

export interface AgentSectionProps {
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

/** A compact trigger: 28 px, 12 px words, a leading mark that says what is being picked. */
const TRIGGER = "h-7 w-full gap-1.5 px-2 text-[12px] data-[size=sm]:h-7";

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
    <span title={title} className="min-w-0 flex-1">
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

/** The card's agent, model, account and permission mode: fixed once its chat has started. */
export function AgentSection({ card, agents, accounts, onChange }: AgentSectionProps) {
  const locked = card.threadId !== null;
  const ofKind = (accounts ?? []).filter((a) => a.kind === card.agent);
  const agent = agents.find((a) => a.id === card.agent);
  const models = agent?.models ?? [];
  const account = ofKind.find((a) => a.id === card.accountId);
  const accountName = account !== undefined ? accountLabel(account) : REMOVED_ACCOUNT;
  return (
    <DrawerSection
      icon="agent"
      title="Agent"
      action={
        locked ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-text-muted" title={LOCKED}>
            <Icon name="lock" className="size-3" aria-hidden="true" />
            Locked
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex gap-1.5">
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
            {models.some((m) => m.id === card.model) ? null : (
              <SelectItem value={card.model}>{card.model}</SelectItem>
            )}
          </Picker>
        </div>
        <div className="flex items-center gap-1.5">
          <Picker
            title={locked ? ACCOUNT_LOCKED : undefined}
            testId="card-account"
            label="Account"
            value={card.accountId}
            disabled={locked}
            onValueChange={(v) => onChange({ accountId: v })}
            lead={<AccountAvatar name={accountName} seed={card.accountId} className="size-4 text-[8px]" />}
          >
            {ofKind.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {accountLabel(a)}
              </SelectItem>
            ))}
            {account === undefined ? <SelectItem value={card.accountId}>{REMOVED_ACCOUNT}</SelectItem> : null}
          </Picker>
          <div
            data-testid="drawer-mode"
            data-value={card.permissionMode}
            role="radiogroup"
            aria-label="Permission mode"
            className="inline-flex h-[30px] shrink-0 items-center rounded-md border border-border p-0.5"
          >
            {MODES.map((mode) => {
              const modeIcon = MODE_ICON[mode];
              const on = card.permissionMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-testid="drawer-mode-option"
                  data-value={mode}
                  title={MODE_LABEL[mode]}
                  onClick={() => {
                    if (!on) onChange({ permissionMode: mode });
                  }}
                  className={cn(
                    "inline-flex h-full items-center gap-1 rounded px-2 text-[12px] focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                    on ? "bg-surface-2 text-text" : "text-text-muted hover:text-text",
                  )}
                >
                  {modeIcon !== undefined ? <Icon name={modeIcon} className="size-3" aria-hidden="true" /> : null}
                  {mode}
                </button>
              );
            })}
          </div>
        </div>
        {locked ? (
          <p data-testid="card-account-locked" className="text-[11px] text-text-muted">
            {ACCOUNT_LOCKED}
          </p>
        ) : null}
      </div>
    </DrawerSection>
  );
}
