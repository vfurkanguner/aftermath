import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { Avatar, initialsOf } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, dialogFooterButton } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  addInvites,
  AGENT_PICKUP,
  AGENT_PICKUP_LABEL,
  type AgentPickup,
  defaultWhere,
  finishPlan,
  INVITE_ROLES,
  type InviteRole,
  invitesToShare,
  MERGE_APPROVERS,
  MERGE_APPROVERS_LABEL,
  type MergeApprovers,
  MOVES,
  ORG_NAME_MAX,
  parseEmails,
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
 * Goal 5, card 1: the Share board dialog (screens
 * V2ShareWhere and V2ShareInvite). Step 1 "Share this board": where it lives (an organization,
 * Personal, or a new organization), what moves to the cloud and what stays on this Mac. Step 2
 * "Who works on it" (organizations only; Personal is only you): invites with roles, "Everyone in
 * <org> can join", which cards agents pick up and who approves merges. The dialog only decides:
 * `onShare` gets the plan and does the sharing (`share-board-button.tsx` makes the organization's
 * board at the auth Worker). Signed out, its last button asks to sign in instead. Personal is
 * only you, so a board is shared to an organization; a shared board reopens on its organization
 * and the options it was shared with.
 */

export const SHARE_COPY = {
  whereTitle: "Share this project",
  whereIntro: "The project and its board move to the cloud so people and their agents work from the same cards. Threads and code stay on each machine",
  whereLabel: "Where it lives",
  whoTitle: "Who works on it",
  whoIntro: "People bring their own agents. An agent works on its owner's machine, with its owner's account",
  personal: "Personal",
  personalMeta: "Only you, synced between your machines",
  orgMeta: (n: number) => `Organization · ${n} ${n === 1 ? "member" : "members"}`,
  newOrg: "Create an organization",
  newOrgMeta: "You invite people next",
  newOrgName: "Organization name",
  newOrgPlaceholder: "Acme",
  movesTo: (name: string) => `Moves to ${name === "" ? "the cloud" : name}`,
  stays: "Stays on this Mac",
  repo: (repo: string, name: string) => [`The project is matched to `, repo, `. Anyone in ${name} who opens this repo is offered it`] as const,
  invitePlaceholder: "Name or email",
  inviteLabel: "Invite by email",
  inviteRole: "Role for new invites",
  invite: "Invite",
  invalid: (list: readonly string[]) => `Not an email: ${list.join(", ")}`,
  full: "That is as many invites as one share takes. Invite more from the organization's settings.",
  failed: "Couldn't share the project. Try again.",
  you: "you",
  removeChip: (email: string) => `Don't invite ${email}`,
  remove: (email: string) => `Remove ${email}`,
  roleOf: (email: string) => `Role for ${email}`,
  openToOrg: (name: string) => `Everyone in ${name} can join`,
  openToOrgHint: (name: string) => `Every member of ${name} is offered it from the repo. Off: only you and the people invited here`,
  agents: "Agents pick up",
  agentsHint: "Saved with the project; agents don't follow it yet",
  merges: "Merging needs",
  mergesHint: "Saved with the project; merges don't follow it yet",
  step: (n: number, of: number) => `Step ${n} of ${of}`,
  back: "Back",
  cancel: "Cancel",
  close: "Close",
  next: "Continue",
  share: "Share project",
  sharing: "Sharing…",
  save: "Save",
  saving: "Saving…",
  sharedWith: (name: string) => `Shared with ${name}. Saving again keeps these options and sends any new invites.`,
  personalNote: "Personal is only you: the project stays on this Mac. Pick or create an organization to share it.",
  signInNote: "Sign in to Aftermath to share this project with your organizations.",
  signIn: "Sign in",
  loading: "Reading your organizations…",
} as const;

/** How the dialog opens: a shared board's organization and the options it was shared with. */
export interface ShareInitial {
  readonly where: ShareWhere;
  readonly openToOrg: boolean;
  readonly agentPickup: AgentPickup;
  readonly mergeApprovers: MergeApprovers;
}

export type ShareResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

type Step = "where" | "who";

export interface ShareBoardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Personal and the organizations the person belongs to. */
  readonly workspaces: readonly Workspace[];
  /** The person sharing: shown as the owner, never invited. */
  readonly me?: { readonly name: string; readonly email?: string };
  /** The repo the board is matched to (`github.com/acme/app`), when known. */
  readonly repo?: string;
  /** Shares the board (resolves once it is shared, or with the words to show). */
  readonly onShare: (plan: SharePlan) => Promise<ShareResult>;
  /** False when no Aftermath account is signed in: the last button asks to sign in. Default true. */
  readonly signedIn?: boolean;
  /** Signed out: "Sign in" (the dialog closes first). */
  readonly onSignIn?: () => void;
  /** The board is shared already: it opens on its organization and options, and saves them. */
  readonly initial?: ShareInitial;
  /** The organization it starts on (asked from that organization); Personal and the first one otherwise. */
  readonly startOn?: string;
  /** Said under the choices (the organizations could not be read, say). */
  readonly notice?: string | null;
  /** The organizations are still being read: the dialog says so and offers only Cancel. */
  readonly loading?: boolean;
}

export function ShareBoardDialog({ open, onOpenChange, loading = false, ...props }: ShareBoardDialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => (busy ? undefined : onOpenChange(o))}>
      {/* The content unmounts when the dialog closes, so each opening starts over at step 1. */}
      <DialogContent data-testid="share-board-dialog" showCloseButton={false} className="flex max-h-5/6 flex-col gap-0 overflow-hidden p-0 sm:max-w-140">
        {/* The steps mount once the organizations are read, so they open on the right choice. */}
        {loading ? <ShareBoardLoading close={() => onOpenChange(false)} /> : <ShareBoardSteps {...props} busy={busy} setBusy={setBusy} close={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

/** While the organizations are read: the title, what is happening, and Cancel. */
function ShareBoardLoading({ close }: { readonly close: () => void }) {
  return (
    <div data-step="loading" className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col gap-1 pt-5 pr-4 pb-4 pl-6">
        <DialogTitle className="text-ui-dialog font-bold">{SHARE_COPY.whereTitle}</DialogTitle>
        <DialogDescription className="sr-only">{SHARE_COPY.whereIntro}</DialogDescription>
      </header>
      <p data-testid="share-loading" role="status" className="px-6 pb-6 text-ui-sm text-text-muted">
        {SHARE_COPY.loading}
      </p>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-sidebar-line py-3.5 pr-4 pl-6">
        <Button type="button" variant="secondary" size="sm" data-testid="share-cancel" onClick={close} className={dialogFooterButton.secondary}>
          {SHARE_COPY.cancel}
        </Button>
      </footer>
    </div>
  );
}

/** A 36 px tile for a workspace: its initial, the accent fill when it is an organization. */
function WorkspaceTile({ name, org }: { readonly name: string; readonly org: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-lg text-ui-md font-semibold",
        org ? "bg-tint-fill text-tint-foreground" : "bg-s3-fill text-text",
      )}
    >
      {initialsOf(name).slice(0, 1)}
    </span>
  );
}

/** One choice of "Where it lives": a card-like row that is a radio. */
function WhereOption({
  checked,
  onSelect,
  tile,
  title,
  meta,
  testId,
}: {
  readonly checked: boolean;
  readonly onSelect: () => void;
  readonly tile: ReactNode;
  readonly title: string;
  readonly meta: string;
  readonly testId: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      data-testid={testId}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-3 rounded-card border px-3.5 py-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        checked ? "border-text bg-surface" : "border-sidebar-line bg-surface hover:bg-s3-fill",
      )}
    >
      {tile}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-medium text-text">{title}</span>
        <span className="truncate text-ui-sm text-text-muted">{meta}</span>
      </span>
      <span
        aria-hidden="true"
        className={cn("size-4 shrink-0 rounded-full border", checked ? "border-4 border-text" : "border-2 border-text-muted")}
      />
    </button>
  );
}

function ItemList({ title, icon, items, testId }: { readonly title: string; readonly icon: IconName; readonly items: ReadonlyArray<{ readonly icon: IconName; readonly text: string }>; readonly testId: string }) {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-2.5">
      <span className="flex items-center gap-1.5 text-ui-sm font-medium text-text">
        <Icon name={icon} size="sm" aria-hidden="true" />
        {title}
      </span>
      <ul className="flex flex-col gap-2">
        {items.map((item) => (
          <li key={item.text} className="flex items-center gap-2 text-ui-sm text-text">
            <Icon name={item.icon} size="sm" aria-hidden="true" className="text-text-muted" />
            {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A role picker (Admin / Member / Viewer, each with what it may do); Create an organization uses it too. */
export function RoleSelect({ value, onChange, label, testId, bare = false }: { readonly value: InviteRole; readonly onChange: (role: InviteRole) => void; readonly label: string; readonly testId: string; readonly bare?: boolean }) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as InviteRole)}>
      <SelectTrigger size="sm" aria-label={label} data-testid={testId} className={cn("shrink-0 text-ui-sm", bare ? "h-7 border-transparent text-text-muted shadow-none" : "gap-1.5 px-2.5 data-[size=sm]:h-8.5")}>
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

/** A label and hint on the left, its control on the right (the design's setting rows). */
function OptionRow({ label, hint, children }: { readonly label: string; readonly hint: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-4 px-3.5 py-2.5">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-base text-text">{label}</span>
        <span className="text-ui-sm text-text-muted">{hint}</span>
      </span>
      {children}
    </div>
  );
}

function Choice<T extends string>({ value, options, labels, onChange, label, testId }: { readonly value: T; readonly options: readonly T[]; readonly labels: Readonly<Record<T, string>>; readonly onChange: (value: T) => void; readonly label: string; readonly testId: string }) {
  return (
    <SegmentedControl aria-label={label} data-testid={testId} data-value={value} value={value} onValueChange={(v) => onChange(v as T)} className="h-7 shrink-0">
      {options.map((o) => (
        <SegmentedControlItem key={o} value={o} data-testid={`${testId}-${o}`} className="h-6 px-2.5 text-ui-sm">
          {labels[o]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

function ShareBoardSteps({
  workspaces,
  me,
  repo,
  onShare,
  signedIn = true,
  onSignIn,
  initial,
  startOn,
  notice,
  busy,
  setBusy,
  close,
}: Omit<ShareBoardDialogProps, "open" | "onOpenChange"> & {
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly close: () => void;
}) {
  const [step, setStep] = useState<Step>("where");
  const [where, setWhere] = useState<ShareWhere>(() => (initial !== undefined && whereProblem(initial.where, workspaces) === null ? initial.where : defaultWhere(workspaces, startOn)));
  const [newName, setNewName] = useState("");
  const [invites, setInvites] = useState<readonly ShareInvite[]>([]);
  const [chips, setChips] = useState<readonly string[]>([]);
  const [draft, setDraft] = useState("");
  const [draftRole, setDraftRole] = useState<InviteRole>("member");
  const [inviteNote, setInviteNote] = useState<string | null>(null);
  const [openToOrg, setOpenToOrg] = useState(initial?.openToOrg ?? true);
  const [agentPickup, setAgentPickup] = useState<AgentPickup>(initial?.agentPickup ?? "assigned");
  const [mergeApprovers, setMergeApprovers] = useState<MergeApprovers>(initial?.mergeApprovers ?? "owner");
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const ids = useId();

  const chosen: ShareWhere = where.kind === "new" ? { kind: "new", name: newName } : where;
  const problem = whereProblem(chosen, workspaces);
  const name = whereName(chosen, workspaces);
  const orgs = workspaces.filter((w): w is Extract<Workspace, { kind: "org" }> => w.kind === "org");
  const personal = chosen.kind === "personal";
  const steps = personal ? 1 : 2;
  const last = personal || step === "who";
  /** Already shared to the chosen organization: the last button saves. */
  const resharing = initial !== undefined && initial.where.kind === "org" && chosen.kind === "org" && chosen.id === initial.where.id;

  /** Typed addresses become chips on Enter, a comma or a space; what is not an address stays typed. */
  const takeDraft = (text: string): void => {
    const { emails, invalid } = parseEmails(text);
    setChips((c) => [...c, ...emails.filter((e) => !c.includes(e))]);
    setDraft(invalid.join(", "));
    setInviteNote(invalid.length > 0 ? SHARE_COPY.invalid(invalid) : null);
  };
  const onDraftKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if ((e.key === "Enter" || e.key === "," || e.key === " ") && draft.trim() !== "") {
      e.preventDefault();
      takeDraft(draft);
    } else if (e.key === "Backspace" && draft === "" && chips.length > 0) setChips((c) => c.slice(0, -1));
  };
  const invite = (): void => {
    const r = addInvites(invites, [...chips, draft].join(" "), draftRole, me?.email);
    setInvites(r.invites);
    setChips([]);
    setDraft(r.invalid.join(", "));
    setInviteNote(r.full ? SHARE_COPY.full : r.invalid.length > 0 ? SHARE_COPY.invalid(r.invalid) : null);
  };

  const next = (): void => {
    setTouched(true);
    if (problem === null) setStep("who");
  };
  const share = async (): Promise<void> => {
    if (!signedIn || personal || problem !== null) return;
    // Addresses typed or made chips but never confirmed with Invite are invited too.
    const pending = personal ? { invites: [], invalid: [], full: false, blocked: false } : invitesToShare(invites, chips, draft, draftRole, me?.email);
    if (!personal && pending.invites !== invites) {
      setInvites(pending.invites);
      setChips([]);
      setDraft(pending.invalid.join(", "));
    }
    if (pending.blocked) {
      setInviteNote(pending.full ? SHARE_COPY.full : SHARE_COPY.invalid(pending.invalid));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await onShare(finishPlan({ where: chosen, invites: pending.invites, openToOrg, agentPickup, mergeApprovers }));
      if (r.ok) close();
      else setError(r.error);
    } catch {
      setError(SHARE_COPY.failed);
    } finally {
      setBusy(false);
    }
  };

  const header = (title: string, intro: string) => (
    <header className="flex shrink-0 items-start gap-3 pt-5 pr-4 pb-4 pl-6">
      <div className="flex flex-1 flex-col gap-1">
        <DialogTitle className="text-ui-dialog font-bold">{title}</DialogTitle>
        <DialogDescription className="sr-only">{intro}</DialogDescription>
      </div>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={SHARE_COPY.close} data-testid="share-close" disabled={busy} onClick={close} className="size-7 text-text-muted">
        <Icon name="close" aria-hidden="true" />
      </Button>
    </header>
  );

  return (
    <div data-step={step} className="flex min-h-0 flex-1 flex-col">
      {step === "where" ? header(SHARE_COPY.whereTitle, SHARE_COPY.whereIntro) : header(SHARE_COPY.whoTitle, SHARE_COPY.whoIntro)}

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pt-1 pb-6">
        {step === "where" ? (
          <>
            <div role="radiogroup" aria-labelledby={`${ids}-where`} data-testid="share-where" className="flex flex-col gap-2">
              <span id={`${ids}-where`} className="text-ui-sm font-medium text-text">
                {SHARE_COPY.whereLabel}
              </span>
              {orgs.map((org) => (
                <WhereOption
                  key={org.id}
                  checked={where.kind === "org" && where.id === org.id}
                  onSelect={() => setWhere({ kind: "org", id: org.id })}
                  tile={<WorkspaceTile name={org.name} org />}
                  title={org.name}
                  meta={SHARE_COPY.orgMeta(org.members)}
                  testId={`share-where-org-${org.id}`}
                />
              ))}
              <WhereOption
                checked={where.kind === "personal"}
                onSelect={() => setWhere({ kind: "personal" })}
                tile={<WorkspaceTile name={me?.name ?? SHARE_COPY.personal} org={false} />}
                title={SHARE_COPY.personal}
                meta={SHARE_COPY.personalMeta}
                testId="share-where-personal"
              />
              {where.kind === "new" ? (
                <WhereOption
                  checked
                  onSelect={() => undefined}
                  tile={<WorkspaceTile name={newName.trim() === "" ? "+" : newName} org />}
                  title={newName.trim() === "" ? SHARE_COPY.newOrg : newName.trim()}
                  meta={SHARE_COPY.newOrgMeta}
                  testId="share-where-new"
                />
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="share-create-org"
                  onClick={() => setWhere({ kind: "new", name: newName })}
                  className="self-start px-2 text-ui-sm font-normal text-text-muted"
                >
                  <Icon name="accounts" size="sm" aria-hidden="true" />
                  {SHARE_COPY.newOrg}
                </Button>
              )}
            </div>
            {where.kind === "new" ? (
              <Field label={SHARE_COPY.newOrgName} error={touched && problem !== null ? problem : undefined}>
                <Input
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
            <div className="h-px shrink-0 bg-sidebar-line" />
            <div className="grid grid-cols-2 gap-4">
              <ItemList title={SHARE_COPY.movesTo(name)} icon="cloud" items={MOVES} testId="share-moves" />
              <ItemList title={SHARE_COPY.stays} icon="computer" items={STAYS} testId="share-stays" />
            </div>
            {repo !== undefined && !personal && name !== "" ? (
              <p data-testid="share-repo" className="text-ui-sm text-text-muted">
                {SHARE_COPY.repo(repo, name)[0]}
                <span className="font-mono">{repo}</span>
                {SHARE_COPY.repo(repo, name)[2]}
              </p>
            ) : null}
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <div className="flex gap-2">
                <label
                  htmlFor={`${ids}-invite`}
                  className="flex min-h-8.5 min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5 rounded-field border border-sidebar-line bg-surface px-2 py-1 focus-within:ring-3 focus-within:ring-ring/50"
                >
                  <span className="sr-only">{SHARE_COPY.inviteLabel}</span>
                  {chips.map((c) => (
                    <span key={c} data-testid="share-invite-chip" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-s3-fill pr-1 pl-2 text-ui-sm text-text">
                      {c}
                      <button type="button" aria-label={SHARE_COPY.removeChip(c)} onClick={() => setChips((l) => l.filter((x) => x !== c))} className="inline-flex size-4 items-center justify-center rounded-sm text-text-muted hover:text-text">
                        <Icon name="close" size="sm" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  <input
                    id={`${ids}-invite`}
                    data-testid="share-invite-input"
                    autoFocus
                    value={draft}
                    placeholder={chips.length === 0 ? SHARE_COPY.invitePlaceholder : undefined}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onDraftKey}
                    className="h-6 min-w-24 flex-1 bg-transparent text-ui-sm text-text outline-none placeholder:text-text-muted"
                  />
                </label>
                <RoleSelect value={draftRole} onChange={setDraftRole} label={SHARE_COPY.inviteRole} testId="share-invite-role" />
                <Button type="button" size="sm" data-testid="share-invite-add" disabled={chips.length === 0 && draft.trim() === ""} onClick={invite} className="h-8.5 rounded-md px-3.5 text-ui-sm">
                  {SHARE_COPY.invite}
                </Button>
              </div>
              {inviteNote === null ? null : (
                <p data-testid="share-invite-note" className="text-ui-sm text-status-danger">
                  {inviteNote}
                </p>
              )}
            </div>

            <ul data-testid="share-people" aria-label={SHARE_COPY.whoTitle} className="flex flex-col">
              <li className="flex min-h-11 items-center gap-2.5 px-0.5">
                <Avatar name={me?.name ?? "You"} seed={me?.email ?? me?.name} size="row" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-ui-base text-text">{me === undefined ? "You" : `${me.name} (${SHARE_COPY.you})`}</span>
                  {me?.email === undefined ? null : <span className="truncate text-ui-sm text-text-muted">{me.email}</span>}
                </span>
                <span className="px-2 text-ui-sm text-text-muted">{ROLE_COPY.owner.label}</span>
              </li>
              {invites.map((i) => (
                <li key={i.email} data-testid="share-invitee" data-email={i.email} data-role={i.role} className="flex min-h-11 items-center gap-2.5 px-0.5">
                  <Avatar name={i.email} size="row" />
                  <span className="min-w-0 flex-1 truncate text-ui-base text-text">{i.email}</span>
                  <RoleSelect bare value={i.role} onChange={(role) => setInvites((l) => setInviteRole(l, i.email, role))} label={SHARE_COPY.roleOf(i.email)} testId="share-invitee-role" />
                  <Button type="button" size="icon-xs" variant="ghost" aria-label={SHARE_COPY.remove(i.email)} data-testid="share-invitee-remove" onClick={() => setInvites((l) => removeInvite(l, i.email))} className="text-text-muted">
                    <Icon name="close" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>

            <div className="flex flex-col divide-y divide-sidebar-line rounded-card bg-surface shadow-hairline">
            <OptionRow label={SHARE_COPY.openToOrg(name)} hint={SHARE_COPY.openToOrgHint(name)}>
              <Switch data-testid="share-open-to-org" aria-label={SHARE_COPY.openToOrg(name)} checked={openToOrg} onCheckedChange={setOpenToOrg} />
            </OptionRow>
            <OptionRow label={SHARE_COPY.agents} hint={SHARE_COPY.agentsHint}>
              <Choice value={agentPickup} options={AGENT_PICKUP} labels={AGENT_PICKUP_LABEL} onChange={setAgentPickup} label={SHARE_COPY.agents} testId="share-agent-pickup" />
            </OptionRow>
            <OptionRow label={SHARE_COPY.merges} hint={SHARE_COPY.mergesHint}>
              <Choice value={mergeApprovers} options={MERGE_APPROVERS} labels={MERGE_APPROVERS_LABEL} onChange={setMergeApprovers} label={SHARE_COPY.merges} testId="share-merge-approvers" />
            </OptionRow>
            </div>
          </>
        )}

        {step === "where" && resharing ? (
          <p data-testid="share-shared-note" className="text-ui-sm text-text-muted">
            {SHARE_COPY.sharedWith(name)}
          </p>
        ) : null}
        {notice === undefined || notice === null ? null : (
          <p data-testid="share-notice" className="text-ui-sm text-text-muted">
            {notice}
          </p>
        )}
        {!signedIn ? (
          <p data-testid="share-sign-in-note" className="text-ui-sm text-text-muted">
            {SHARE_COPY.signInNote}
          </p>
        ) : personal ? (
          <p data-testid="share-personal-note" className="text-ui-sm text-text-muted">
            {SHARE_COPY.personalNote}
          </p>
        ) : null}
        {error === null ? null : (
          <p data-testid="share-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}
      </div>

      <footer className="flex shrink-0 items-center gap-2 border-t border-sidebar-line py-3.5 pr-4 pl-6">
        <span data-testid="share-step" className="flex flex-1 items-center gap-1.5">
          {steps > 1 ? (
            <>
              {Array.from({ length: steps }, (_, i) => (
                <span
                  key={i}
                  aria-hidden="true"
                  className={cn("h-0.75 w-4.5 rounded-full", i < (step === "where" ? 1 : 2) ? "bg-text" : "bg-s3-fill-2")}
                />
              ))}
              <span className="sr-only">{SHARE_COPY.step(step === "where" ? 1 : 2, steps)}</span>
            </>
          ) : null}
        </span>
        {step === "where" ? (
          <Button type="button" variant="secondary" size="sm" data-testid="share-cancel" disabled={busy} onClick={close} className={dialogFooterButton.secondary}>
            {SHARE_COPY.cancel}
          </Button>
        ) : (
          <Button type="button" variant="secondary" size="sm" data-testid="share-back" disabled={busy} onClick={() => setStep("where")} className={dialogFooterButton.secondary}>
            {SHARE_COPY.back}
          </Button>
        )}
        {last && !signedIn ? (
          <Button
            type="button"
            size="sm"
            data-testid="share-sign-in"
            onClick={() => {
              close();
              onSignIn?.();
            }}
            className={dialogFooterButton.primary}
          >
            {SHARE_COPY.signIn}
          </Button>
        ) : last ? (
          <Button type="button" size="sm" data-testid="share-submit" disabled={personal || busy || problem !== null} onClick={() => void share()} className={dialogFooterButton.primary}>
            {busy ? (resharing ? SHARE_COPY.saving : SHARE_COPY.sharing) : resharing ? SHARE_COPY.save : SHARE_COPY.share}
          </Button>
        ) : (
          <Button type="button" size="sm" data-testid="share-next" onClick={next} disabled={touched && problem !== null} className={dialogFooterButton.primary}>
            {SHARE_COPY.next}
          </Button>
        )}
      </footer>
    </div>
  );
}
