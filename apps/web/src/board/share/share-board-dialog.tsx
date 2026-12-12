import { type FormEvent, type ReactNode, useId, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, SettingRow } from "@/components/ui/field";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Stepper } from "@/components/ui/stepper";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  addInvites,
  AGENT_PICKUP,
  AGENT_PICKUP_COPY,
  type AgentPickup,
  defaultWhere,
  finishPlan,
  INVITE_ROLES,
  type InviteRole,
  isOrg,
  MERGE_APPROVERS,
  MERGE_APPROVERS_COPY,
  type MergeApprovers,
  MOVES,
  ORG_NAME_MAX,
  removeInvite,
  ROLE_COPY,
  setInviteRole,
  type ShareInvite,
  type SharePlan,
  type ShareWhere,
  STAYS,
  whereName,
  whereProblem,
  type Workspace,
} from "./share-plan";

/*
 * Goal 5, card 1: the Share board dialog (artboards `current-V2ShareWhere`, `current-V2ShareInvite`).
 * Two steps. "Where it lives": an organization, Personal, or a new organization, and what moves to
 * the cloud with the board and what stays on each machine. "Who works on it": invites with roles,
 * "Everyone in <org> can join", what agents may pick up and who approves merges. The dialog only
 * decides: `onShare` gets the plan and does the sharing. Without `onShare` the last step says
 * sharing is not available yet and its button stays off.
 */

export const SHARE_COPY = {
  title: "Share board",
  stepWhere: "Where it lives",
  stepWho: "Who works on it",
  whereIntro: "The board moves to the cloud so others can work on it. Your machine keeps working on it as before.",
  whoIntro: (name: string) => `People you invite see the board in ${name}. Their agents run on their own machines.`,
  personal: "Personal",
  personalMeta: "Only people you invite",
  orgMeta: (n: number) => `${n} ${n === 1 ? "member" : "members"}`,
  newOrg: "Create an organization",
  newOrgMeta: "Name it now, invite people next",
  newOrgName: "Organization name",
  newOrgPlaceholder: "Acme",
  moves: "Moves to the cloud",
  stays: "Stays on each machine",
  invite: "Invite",
  invitePlaceholder: "Emails, separated by commas",
  inviteLabel: "Invite people",
  inviteRole: "Role for new invites",
  invalid: (list: readonly string[]) => `Not an email: ${list.join(", ")}`,
  full: "That is as many invites as one share takes. Invite more from the organization's settings.",
  you: "You",
  remove: (email: string) => `Remove ${email}`,
  roleOf: (email: string) => `Role for ${email}`,
  openToOrg: (name: string) => `Everyone in ${name} can join`,
  openToOrgHint: "Members find the board in the workspace and join it without an invite.",
  agents: "Agents may pick up",
  merges: "Merges are approved by",
  back: "Back",
  cancel: "Cancel",
  next: "Continue",
  share: "Share board",
  sharing: "Sharing…",
  unavailable: "Shared boards aren't available yet. Your choices aren't saved.",
} as const;

export type ShareResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

type Step = "where" | "who";
const STEPS = [
  { id: "where", label: SHARE_COPY.stepWhere },
  { id: "who", label: SHARE_COPY.stepWho },
] as const;

export interface ShareBoardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The board's (project's) name, for the description. */
  readonly boardName: string;
  /** Personal and the organizations the person belongs to. */
  readonly workspaces: readonly Workspace[];
  /** The person sharing: shown as the owner, never invited. */
  readonly me?: { readonly name: string; readonly email?: string };
  /** Shares the board; absent while shared boards are not available. */
  readonly onShare?: (plan: SharePlan) => Promise<ShareResult>;
}

/** One choice of step 1: a row that reads as a radio (the whole row is the target). */
function WhereOption({
  checked,
  onSelect,
  icon,
  title,
  meta,
  testId,
}: {
  readonly checked: boolean;
  readonly onSelect: () => void;
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta: string;
  readonly testId: string;
}) {
  return (
    <ListItem
      asChild
      selected={checked}
      icon={icon}
      title={title}
      meta={meta}
      trailing={
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 items-center justify-center rounded-full border",
            checked ? "border-tint-fill bg-tint-fill text-tint-foreground" : "border-border",
          )}
        >
          {checked ? <span className="size-1.5 rounded-full bg-current" /> : null}
        </span>
      }
    >
      <button type="button" role="radio" aria-checked={checked} data-testid={testId} data-checked={checked} onClick={onSelect} />
    </ListItem>
  );
}

/** What moves with the board, and what stays: two short lists side by side. */
function MovesAndStays() {
  const column = (title: string, icon: IconName, items: readonly string[], testId: string) => (
    <div data-testid={testId} className="flex min-w-0 flex-1 flex-col gap-2 rounded-md border border-border bg-surface-2 p-3">
      <span className="flex items-center gap-1.5 text-ui-sm font-medium text-text">
        <Icon name={icon} size="sm" aria-hidden="true" />
        {title}
      </span>
      <ul className="flex flex-col gap-1 text-ui-sm text-text-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
  return (
    <div className="flex gap-3">
      {column(SHARE_COPY.moves, "cloud", MOVES, "share-moves")}
      {column(SHARE_COPY.stays, "computer", STAYS, "share-stays")}
    </div>
  );
}

function RoleSelect({
  value,
  onChange,
  label,
  testId,
  className,
}: {
  readonly value: InviteRole;
  readonly onChange: (role: InviteRole) => void;
  readonly label: string;
  readonly testId: string;
  readonly className?: string;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as InviteRole)}>
      <SelectTrigger size="sm" aria-label={label} data-testid={testId} className={cn("w-28 shrink-0", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {INVITE_ROLES.map((role) => (
          <SelectItem key={role} value={role} textValue={ROLE_COPY[role].label}>
            <span className="flex flex-col">
              <span>{ROLE_COPY[role].label}</span>
              <span className="text-ui-xs text-text-muted">{ROLE_COPY[role].meaning}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function ChoiceSelect<T extends string>({
  value,
  options,
  copy,
  onChange,
  testId,
}: {
  readonly value: T;
  readonly options: readonly T[];
  readonly copy: Readonly<Record<T, { readonly label: string; readonly meaning: string }>>;
  readonly onChange: (value: T) => void;
  readonly testId: string;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)}>
      <SelectTrigger size="sm" data-testid={testId} className="w-52 shrink-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o} value={o} textValue={copy[o].label}>
            <span className="flex flex-col">
              <span>{copy[o].label}</span>
              <span className="text-ui-xs text-text-muted">{copy[o].meaning}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ShareBoardDialog({ open, onOpenChange, ...props }: ShareBoardDialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => (busy ? undefined : onOpenChange(o))}>
      {/* The content unmounts when the dialog closes, so each opening starts over at step 1. */}
      <DialogContent data-testid="share-board-dialog" className="max-w-xl gap-5">
        <ShareBoardSteps {...props} busy={busy} setBusy={setBusy} close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ShareBoardSteps({
  boardName,
  workspaces,
  me,
  onShare,
  busy,
  setBusy,
  close,
}: Omit<ShareBoardDialogProps, "open" | "onOpenChange"> & {
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly close: () => void;
}) {
  const [step, setStep] = useState<Step>("where");
  const [where, setWhere] = useState<ShareWhere>(() => defaultWhere(workspaces));
  const [newName, setNewName] = useState("");
  const [invites, setInvites] = useState<readonly ShareInvite[]>([]);
  const [draft, setDraft] = useState("");
  const [draftRole, setDraftRole] = useState<InviteRole>("member");
  const [inviteNote, setInviteNote] = useState<string | null>(null);
  const [openToOrg, setOpenToOrg] = useState(true);
  const [agentPickup, setAgentPickup] = useState<AgentPickup>("own");
  const [mergeApprovers, setMergeApprovers] = useState<MergeApprovers>("admins");
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const nameId = useId();

  const chosen: ShareWhere = where.kind === "new" ? { kind: "new", name: newName } : where;
  const problem = whereProblem(chosen, workspaces);
  const name = whereName(chosen, workspaces);
  const orgs = workspaces.filter((w): w is Extract<Workspace, { kind: "org" }> => w.kind === "org");

  const invite = (e?: FormEvent) => {
    e?.preventDefault();
    const r = addInvites(invites, draft, draftRole, me?.email);
    setInvites(r.invites);
    setInviteNote(r.full ? SHARE_COPY.full : r.invalid.length > 0 ? SHARE_COPY.invalid(r.invalid) : null);
    setDraft(r.invalid.join(", "));
  };

  const next = () => {
    setTouched(true);
    if (problem === null) setStep("who");
  };

  const share = async () => {
    if (onShare === undefined || problem !== null) return;
    setBusy(true);
    setError(null);
    const r = await onShare(finishPlan({ where: chosen, invites, openToOrg, agentPickup, mergeApprovers }));
    setBusy(false);
    if (r.ok) close();
    else setError(r.error);
  };

  return (
    <>
        <DialogHeader data-step={step}>
          <DialogTitle>{SHARE_COPY.title}</DialogTitle>
          <DialogDescription>{step === "where" ? SHARE_COPY.whereIntro : SHARE_COPY.whoIntro(name)}</DialogDescription>
        </DialogHeader>
        <Stepper steps={STEPS} current={step} done={step === "who" ? ["where"] : []} aria-label={`${SHARE_COPY.title}: ${boardName}`} />

        {step === "where" ? (
          <div className="flex flex-col gap-4">
            <div role="radiogroup" aria-label={SHARE_COPY.stepWhere} data-testid="share-where" className="flex flex-col gap-1">
              {orgs.map((org) => (
                <WhereOption
                  key={org.id}
                  checked={where.kind === "org" && where.id === org.id}
                  onSelect={() => setWhere({ kind: "org", id: org.id })}
                  icon={<Avatar name={org.name} seed={org.id} size="md" />}
                  title={org.name}
                  meta={SHARE_COPY.orgMeta(org.members)}
                  testId={`share-where-org-${org.id}`}
                />
              ))}
              <WhereOption
                checked={where.kind === "personal"}
                onSelect={() => setWhere({ kind: "personal" })}
                icon={me === undefined ? <Icon name="account" size="lg" /> : <Avatar name={me.name} seed={me.email ?? me.name} size="md" />}
                title={SHARE_COPY.personal}
                meta={SHARE_COPY.personalMeta}
                testId="share-where-personal"
              />
              <WhereOption
                checked={where.kind === "new"}
                onSelect={() => setWhere({ kind: "new", name: newName })}
                icon={<Icon name="add" size="lg" />}
                title={SHARE_COPY.newOrg}
                meta={SHARE_COPY.newOrgMeta}
                testId="share-where-new"
              />
            </div>
            {where.kind === "new" ? (
              <Field label={SHARE_COPY.newOrgName} error={touched && problem !== null ? problem : undefined}>
                <Input
                  id={nameId}
                  data-testid="share-new-org-name"
                  autoFocus
                  value={newName}
                  maxLength={ORG_NAME_MAX + 1}
                  placeholder={SHARE_COPY.newOrgPlaceholder}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") next();
                  }}
                />
              </Field>
            ) : null}
            <MovesAndStays />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <form onSubmit={invite} className="flex flex-col gap-1.5">
              <label htmlFor={`${nameId}-invite`} className="text-ui-base font-medium text-text">
                {SHARE_COPY.inviteLabel}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={`${nameId}-invite`}
                  data-testid="share-invite-input"
                  autoFocus
                  value={draft}
                  placeholder={SHARE_COPY.invitePlaceholder}
                  onChange={(e) => setDraft(e.target.value)}
                  className="h-8 min-w-0 flex-1"
                />
                <RoleSelect value={draftRole} onChange={setDraftRole} label={SHARE_COPY.inviteRole} testId="share-invite-role" />
                <Button type="submit" size="sm" variant="secondary" data-testid="share-invite-add" disabled={draft.trim() === ""}>
                  {SHARE_COPY.invite}
                </Button>
              </div>
              {inviteNote === null ? null : (
                <p data-testid="share-invite-note" className="text-ui-sm text-status-danger">
                  {inviteNote}
                </p>
              )}
            </form>

            <ul data-testid="share-people" aria-label={SHARE_COPY.stepWho} className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
              <li>
                <ListItem
                  icon={<Avatar name={me?.name ?? SHARE_COPY.you} seed={me?.email ?? me?.name} size="md" />}
                  title={me === undefined ? SHARE_COPY.you : `${me.name} (${SHARE_COPY.you.toLowerCase()})`}
                  meta={me?.email}
                  trailing={ROLE_COPY.owner.label}
                />
              </li>
              {invites.map((i) => (
                <li key={i.email} data-testid="share-invitee" data-email={i.email} data-role={i.role}>
                  <ListItem
                    icon={<Avatar name={i.email} size="md" />}
                    title={i.email}
                    trailing={
                      <>
                        <RoleSelect value={i.role} onChange={(role) => setInvites((l) => setInviteRole(l, i.email, role))} label={SHARE_COPY.roleOf(i.email)} testId="share-invitee-role" />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={SHARE_COPY.remove(i.email)}
                          data-testid="share-invitee-remove"
                          onClick={() => setInvites((l) => removeInvite(l, i.email))}
                        >
                          <Icon name="close" aria-hidden="true" />
                        </Button>
                      </>
                    }
                  />
                </li>
              ))}
            </ul>

            <div className="flex flex-col divide-y divide-border rounded-md border border-border">
              {isOrg(chosen) ? (
                <SettingRow label={SHARE_COPY.openToOrg(name)} hint={SHARE_COPY.openToOrgHint}>
                  <Switch data-testid="share-open-to-org" checked={openToOrg} onCheckedChange={setOpenToOrg} />
                </SettingRow>
              ) : null}
              <SettingRow label={SHARE_COPY.agents} hint={AGENT_PICKUP_COPY[agentPickup].meaning}>
                <ChoiceSelect value={agentPickup} options={AGENT_PICKUP} copy={AGENT_PICKUP_COPY} onChange={setAgentPickup} testId="share-agent-pickup" />
              </SettingRow>
              <SettingRow label={SHARE_COPY.merges} hint={MERGE_APPROVERS_COPY[mergeApprovers].meaning}>
                <ChoiceSelect value={mergeApprovers} options={MERGE_APPROVERS} copy={MERGE_APPROVERS_COPY} onChange={setMergeApprovers} testId="share-merge-approvers" />
              </SettingRow>
            </div>

            {onShare === undefined ? (
              <p data-testid="share-unavailable" className="text-ui-sm text-text-muted">
                {SHARE_COPY.unavailable}
              </p>
            ) : null}
            {error === null ? null : (
              <p data-testid="share-error" role="alert" className="text-ui-sm text-status-danger">
                {error}
              </p>
            )}
          </div>
        )}

        <DialogFooter className="sm:justify-between">
          {step === "where" ? (
            <Button type="button" variant="secondary" size="sm" data-testid="share-cancel" onClick={close}>
              {SHARE_COPY.cancel}
            </Button>
          ) : (
            <Button type="button" variant="secondary" size="sm" data-testid="share-back" disabled={busy} onClick={() => setStep("where")}>
              <Icon name="arrowLeft" aria-hidden="true" />
              {SHARE_COPY.back}
            </Button>
          )}
          {step === "where" ? (
            <Button type="button" size="sm" data-testid="share-next" onClick={next} disabled={touched && problem !== null}>
              {SHARE_COPY.next}
            </Button>
          ) : (
            <Button type="button" size="sm" data-testid="share-submit" disabled={onShare === undefined || busy} onClick={() => void share()}>
              <Icon name="cloud" aria-hidden="true" />
              {busy ? SHARE_COPY.sharing : SHARE_COPY.share}
            </Button>
          )}
        </DialogFooter>
    </>
  );
}
