import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { RoleSelect } from "@/board/share/share-board-dialog";
import { addInvites, type InviteRole, ORG_NAME_MAX, removeInvite, ROLE_COPY, setInviteRole, type ShareInvite } from "@/board/share/share-plan";
import { BrandLogo } from "@/components/brand-logo";
import { Avatar, initialsOf } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, dialogFooterButton } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { workEmailDomain } from "@/onboarding/onboarding-model";
import { Group, StepBars } from "@/onboarding/onboarding-ui";
import {
  ADDRESS_HOST,
  ADDRESS_MAX,
  addressFromName,
  cleanAddress,
  type CreateOrgPlan,
  doneSummary,
  finishCreateOrgPlan,
  nameStepProblem,
  type OrgBoard,
  ORG_TOOLS,
  type OrgTool,
  toggleBoard,
} from "./create-org-plan";
import { OrgLogoPicker } from "./org-logo-picker";

/*
 * Goal 5, card 5: Create an organization. Four steps
 * in one 560 px dialog: name and address (join by email domain), invite the team, connect tools,
 * move boards in. The dialog only decides: `onCreate` gets the plan and makes the organization.
 * Sending invites and connecting tools need the organization in the cloud; until then those steps
 * say so, and what was typed rides along in the plan.
 */

export const CREATE_ORG_COPY = {
  nameTitle: "Create an organization",
  nameIntro: "A shared home for boards, people and their agents. Chats and code stay on each machine",
  logoHint: "The name's first letter is its logo until you upload one",
  name: "Name",
  namePlaceholder: "Acme",
  address: "Address",
  addressHint: "Used in invite links",
  joinByDomain: "Join by email domain",
  joinByDomainHint: (domain: string) => `Anyone signing in with an @${domain} address joins as a Member`,
  joinByDomainOff: "Sign in with a work email to let your team join by its domain",
  domain: "Domain",
  domainHint: (email: string) => `From your account, ${email}`,
  inviteTitle: "Invite your team",
  inviteIntro: "They get an email and can join from any Aftermath app. Each person brings their own agents and accounts",
  invitePlaceholder: "Emails, separated by commas",
  inviteLabel: "Invite by email",
  inviteRole: "Role for new invites",
  add: "Add",
  invalid: (list: readonly string[]) => `Not an email: ${list.join(", ")}`,
  full: "That is as many invites as one go takes. Invite more from the organization's settings.",
  you: "you",
  willInvite: "Will be invited",
  roleOf: (email: string) => `Role for ${email}`,
  remove: (email: string) => `Remove ${email}`,
  roles: "Roles",
  invitesLater: (name: string) => `Invites go out once ${name} syncs to the cloud, which isn't available yet`,
  connectTitle: "Connect your tools",
  connectIntro: (name: string) => `Connected once for ${name}. Every shared board can use them, nobody connects again`,
  connect: "Connect",
  connectLater: "Connecting tools for an organization isn't available yet. You can connect them later from the organization's settings",
  agentsNote: "Agents never use these connections to run. They use the account of the person who owns the card",
  doneTitle: (name: string) => `${name} is ready`,
  moveBoards: (name: string) => `Move boards to ${name}`,
  open: (name: string) => `Open ${name}`,
  step: (n: number) => `Step ${n} of 4`,
  skip: "Skip for now",
  cancel: "Cancel",
  back: "Back",
  close: "Close",
  next: "Continue",
} as const;

const TOOL_COPY: Readonly<Record<OrgTool, { readonly name: string; readonly meta: string }>> = {
  github: { name: "GitHub", meta: "People are offered a board when they open one of the organization's repos" },
  jira: { name: "Jira", meta: "Pull issues assigned to agents onto the board, two-way" },
  linear: { name: "Linear", meta: "Pull issues from a team onto the board, two-way" },
};

const STEPS = ["name", "invite", "connect", "done"] as const;
type Step = (typeof STEPS)[number];

export interface CreateOrgDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The person creating it: the owner, never invited; their work email's domain can let others join. */
  readonly me?: { readonly name: string; readonly email?: string };
  /** The local boards (Personal) that could move into the organization. */
  readonly boards: readonly OrgBoard[];
  /** Makes the organization. */
  readonly onCreate: (plan: CreateOrgPlan) => void;
}

export function CreateOrgDialog({ open, onOpenChange, ...props }: CreateOrgDialogProps) {
  // At the last step ("<name> is ready") Escape or a click outside is the same as Open: the
  // organization the step just announced is made, not dropped.
  const dismiss = useRef<(() => void) | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && dismiss.current !== null) dismiss.current();
        else onOpenChange(next);
      }}
    >
      {/* The content unmounts when the dialog closes, so each opening starts over at step 1. */}
      <DialogContent data-testid="create-org-dialog" showCloseButton={false} className="flex max-h-5/6 flex-col gap-0 overflow-hidden p-0 sm:max-w-140">
        <CreateOrgSteps {...props} close={() => onOpenChange(false)} dismiss={dismiss} />
      </DialogContent>
    </Dialog>
  );
}

/** The organization's tile: its logo, else its letter on a neutral raised tile (UI v3 workspace tiles). */
function OrgTile({ name, logo, className }: { readonly name: string; readonly logo?: string | undefined; readonly className: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="create-org-tile"
      data-logo={logo === undefined ? undefined : "true"}
      className={cn("flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-surface-2 font-semibold text-text ring-1 ring-sidebar-line ring-inset", className)}
    >
      {logo === undefined ? initialsOf(name.trim() === "" ? "?" : name).slice(0, 1) : <img src={logo} alt="" draggable={false} className="size-full object-cover" />}
    </span>
  );
}

/** Where the four steps stand: a bar per step, the ones reached filled. */
function StepDots({ step }: { readonly step: Step }) {
  const at = STEPS.indexOf(step);
  return <StepBars at={at} of={STEPS.length} label={CREATE_ORG_COPY.step(at + 1)} data-testid="create-org-step" data-step={at + 1} />;
}

/** A label and hint on the left, its control on the right (a row of a group). */
function OptionRow({ label, hint, children }: { readonly label: string; readonly hint: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-14 items-center gap-4 px-3.5 py-2.5">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-base text-text">{label}</span>
        <span className="text-ui-sm text-text-muted">{hint}</span>
      </span>
      {children}
    </div>
  );
}

function CreateOrgSteps({
  me,
  boards,
  onCreate,
  close,
  dismiss,
}: Omit<CreateOrgDialogProps, "open" | "onOpenChange"> & { readonly close: () => void; readonly dismiss: RefObject<(() => void) | null> }) {
  const [step, setStep] = useState<Step>("name");
  const [name, setName] = useState("");
  const [logo, setLogo] = useState<string | undefined>(undefined);
  const [typedAddress, setTypedAddress] = useState<string | null>(null);
  const domain = workEmailDomain(me?.email);
  const [joinByDomain, setJoinByDomain] = useState(domain !== null);
  const [invites, setInvites] = useState<readonly ShareInvite[]>([]);
  const [draft, setDraft] = useState("");
  const [draftRole, setDraftRole] = useState<InviteRole>("member");
  const [inviteNote, setInviteNote] = useState<string | null>(null);
  // The boards left out: every board starts ticked, whenever the list arrives.
  const [unpicked, setUnpicked] = useState<readonly string[]>([]);
  const [touched, setTouched] = useState(false);

  // The address follows the name until the person edits it.
  const address = typedAddress ?? addressFromName(name);
  const problem = nameStepProblem(name, address);
  const shown = name.trim() === "" ? CREATE_ORG_COPY.namePlaceholder : name.trim();
  // An address made from a missing name is not a problem of its own: the name's error says it.
  const addressError = touched && (typedAddress !== null || problem?.name === undefined) ? problem?.address : undefined;

  const go = (to: Step): void => setStep(to);
  const next = (): void => {
    if (step === "name") {
      setTouched(true);
      if (problem === null) go("invite");
    } else if (step === "invite") go("connect");
    else if (step === "connect") go("done");
  };
  // Skipping the invites means inviting no one; skipping the tools changes nothing yet.
  const skip = (): void => {
    if (step === "invite") {
      setInvites([]);
      setDraft("");
      setInviteNote(null);
    }
    next();
  };
  const back = (): void => go(STEPS[Math.max(0, STEPS.indexOf(step) - 1)] ?? "name");
  const add = (): void => {
    const r = addInvites(invites, draft, draftRole, me?.email);
    setInvites(r.invites);
    setDraft(r.invalid.join(", "));
    setInviteNote(r.full ? CREATE_ORG_COPY.full : r.invalid.length > 0 ? CREATE_ORG_COPY.invalid(r.invalid) : null);
  };
  const create = (): void => {
    if (problem !== null) return;
    onCreate(
      finishCreateOrgPlan({
        name,
        address,
        joinDomain: joinByDomain ? domain : null,
        ...(logo === undefined ? {} : { logo }),
        invites,
        boards: boards.filter((b) => !unpicked.includes(b.id)).map((b) => b.id),
      }),
    );
    close();
  };

  useEffect(() => {
    dismiss.current = step === "done" ? create : null;
    return () => {
      dismiss.current = null;
    };
  });

  // UI v3: the title alone; the intro stays for screen readers.
  const header = (title: string, intro: string) => (
    <header className="flex shrink-0 items-center gap-3 pt-5 pr-4 pb-5 pl-6">
      <div className="flex flex-1 flex-col">
        <DialogTitle className="text-ui-dialog font-bold">{title}</DialogTitle>
        <DialogDescription className="sr-only">{intro}</DialogDescription>
      </div>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={CREATE_ORG_COPY.close} data-testid="create-org-close" onClick={close} className="size-7 text-text-muted">
        <Icon name="close" aria-hidden="true" />
      </Button>
    </header>
  );

  return (
    <div data-step={step} className="flex min-h-0 flex-1 flex-col">
      {step === "name" ? header(CREATE_ORG_COPY.nameTitle, CREATE_ORG_COPY.nameIntro) : null}
      {step === "invite" ? header(CREATE_ORG_COPY.inviteTitle, CREATE_ORG_COPY.inviteIntro) : null}
      {step === "connect" ? header(CREATE_ORG_COPY.connectTitle, CREATE_ORG_COPY.connectIntro(shown)) : null}
      {step === "done" ? (
        <div className="flex shrink-0 flex-col items-center gap-3 px-6 pt-8 pb-2 text-center">
          <OrgTile name={name} logo={logo} className="size-16 text-ui-display" />
          <DialogTitle className="text-ui-headline font-bold">{CREATE_ORG_COPY.doneTitle(shown)}</DialogTitle>
          <DialogDescription data-testid="create-org-summary" className="max-w-100 text-ui-sm text-text-muted">
            {doneSummary(shown, invites.length, boards.length)}
          </DialogDescription>
        </div>
      ) : null}

      <div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-6", step === "done" ? "gap-2 pt-4" : "gap-4 pt-0")}>
        {step === "name" ? (
          <>
            <div className="flex items-center gap-3">
              <OrgTile name={name} logo={logo} className="size-14 text-ui-tile" />
              <OrgLogoPicker testId="create-org-logo" logo={logo} onPicked={(next) => setLogo(next ?? undefined)} />
              <span className="sr-only">{CREATE_ORG_COPY.logoHint}</span>
            </div>
            <Field size="sm" label={CREATE_ORG_COPY.name} error={touched ? problem?.name : undefined}>
              <Input
                data-testid="create-org-name"
                autoFocus
                value={name}
                maxLength={ORG_NAME_MAX + 1}
                placeholder={CREATE_ORG_COPY.namePlaceholder}
                className="h-8.5 rounded-lg px-2.5 text-ui-base"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") next();
                }}
              />
            </Field>
            <Field size="sm" label={CREATE_ORG_COPY.address} hint={addressError === undefined ? CREATE_ORG_COPY.addressHint : undefined} error={addressError}>
              <div className="flex h-8.5 items-center rounded-lg border border-input bg-surface px-2.5 font-mono text-ui-base focus-within:ring-3 focus-within:ring-ring/50">
                <span className="text-text-muted">{ADDRESS_HOST}</span>
                <input
                  data-testid="create-org-address"
                  value={address}
                  maxLength={ADDRESS_MAX}
                  placeholder={addressFromName(CREATE_ORG_COPY.namePlaceholder)}
                  onChange={(e) => setTypedAddress(cleanAddress(e.target.value))}
                  className="h-full min-w-0 flex-1 bg-transparent text-text outline-none placeholder:text-text-muted"
                />
              </div>
            </Field>
            <Group className="mt-1">
              <OptionRow
                label={CREATE_ORG_COPY.joinByDomain}
                hint={domain === null ? CREATE_ORG_COPY.joinByDomainOff : CREATE_ORG_COPY.joinByDomainHint(domain)}
              >
                <Switch
                  data-testid="create-org-join-by-domain"
                  aria-label={CREATE_ORG_COPY.joinByDomain}
                  checked={domain !== null && joinByDomain}
                  disabled={domain === null}
                  onCheckedChange={setJoinByDomain}
                />
              </OptionRow>
              {domain !== null && joinByDomain ? (
                <label className="flex min-h-11 items-center gap-4 px-3.5 py-1.5" title={CREATE_ORG_COPY.domainHint(me?.email ?? "")}>
                  <span className="min-w-0 flex-1 text-ui-base text-text">{CREATE_ORG_COPY.domain}</span>
                  <input
                    data-testid="create-org-domain"
                    value={domain}
                    readOnly
                    size={Math.max(4, domain.length)}
                    className="h-7 rounded-md bg-s3-fill px-2 text-center text-ui-sm text-text outline-none"
                  />
                </label>
              ) : null}
            </Group>
          </>
        ) : null}

        {step === "invite" ? (
          <>
            <div className="flex flex-col gap-1.5">
              <div className="flex gap-2">
                <Input
                  data-testid="create-org-invite-input"
                  aria-label={CREATE_ORG_COPY.inviteLabel}
                  autoFocus
                  value={draft}
                  placeholder={CREATE_ORG_COPY.invitePlaceholder}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && draft.trim() !== "") {
                      e.preventDefault();
                      add();
                    }
                  }}
                  className="h-8.5 min-w-0 flex-1 rounded-lg px-2.5 text-ui-base"
                />
                <RoleSelect value={draftRole} onChange={setDraftRole} label={CREATE_ORG_COPY.inviteRole} testId="create-org-invite-role" />
                <Button type="button" size="sm" data-testid="create-org-invite-add" disabled={draft.trim() === ""} onClick={add} className="h-8.5 rounded-md px-3.5 text-ui-sm">
                  {CREATE_ORG_COPY.add}
                </Button>
              </div>
              {inviteNote === null ? null : (
                <p data-testid="create-org-invite-note" className="text-ui-sm text-status-danger">
                  {inviteNote}
                </p>
              )}
            </div>
            <ul data-testid="create-org-people" aria-label={CREATE_ORG_COPY.inviteTitle} className="flex flex-col">
              <li className="flex min-h-11 items-center gap-2.5">
                <Avatar name={me?.name ?? "You"} seed={me?.email ?? me?.name} size="row" />
                <span className="min-w-0 flex-1 truncate text-ui-base text-text">
                  {`${me?.email ?? me?.name ?? "You"} (${CREATE_ORG_COPY.you})`}
                </span>
                <span className="px-2 text-ui-sm text-text-muted">{ROLE_COPY.owner.label}</span>
              </li>
              {invites.map((i) => (
                <li key={i.email} data-testid="create-org-invitee" data-email={i.email} data-role={i.role} className="flex min-h-11 items-center gap-2.5">
                  <Avatar name={i.email} size="row" />
                  <span className="min-w-0 flex-1 truncate text-ui-base text-text">{i.email}</span>
                  <span className="text-ui-sm text-text-muted">{CREATE_ORG_COPY.willInvite}</span>
                  <RoleSelect bare value={i.role} onChange={(role) => setInvites((l) => setInviteRole(l, i.email, role))} label={CREATE_ORG_COPY.roleOf(i.email)} testId="create-org-invitee-role" />
                  <Button type="button" size="icon-xs" variant="ghost" aria-label={CREATE_ORG_COPY.remove(i.email)} data-testid="create-org-invitee-remove" onClick={() => setInvites((l) => removeInvite(l, i.email))} className="text-text-muted">
                    <Icon name="close" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
            {invites.length > 0 ? (
              <p data-testid="create-org-invites-later" className="text-ui-sm text-text-muted">
                {CREATE_ORG_COPY.invitesLater(shown)}
              </p>
            ) : null}
          </>
        ) : null}

        {step === "connect" ? (
          <>
            <Group>
              {ORG_TOOLS.map((tool) => (
                <div key={tool} data-testid={`create-org-tool-${tool}`} className="flex min-h-15 items-center gap-3 px-3.5 py-2">
                  <BrandLogo id={tool} size="lg" />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-ui-base font-semibold text-text">{TOOL_COPY[tool].name}</span>
                    <span className="text-ui-sm text-text-muted">{TOOL_COPY[tool].meta}</span>
                  </span>
                  <Button type="button" variant="secondary" size="compact" disabled data-testid={`create-org-connect-${tool}`} className="px-3 font-semibold">
                    {CREATE_ORG_COPY.connect}
                  </Button>
                </div>
              ))}
            </Group>
            <p data-testid="create-org-connect-later" className="text-ui-sm text-text-muted">
              {CREATE_ORG_COPY.connectLater}
            </p>
            <p className="text-ui-sm text-text-muted">{CREATE_ORG_COPY.agentsNote}</p>
          </>
        ) : null}

        {step === "done" && boards.length > 0 ? (
          <>
            <span className="px-0.5 text-ui-base font-semibold text-text">{CREATE_ORG_COPY.moveBoards(shown)}</span>
            <Group>
              {boards.map((b) => {
                const on = !unpicked.includes(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    data-testid="create-org-board"
                    data-board-id={b.id}
                    onClick={() => setUnpicked((l) => toggleBoard(l, b.id))}
                    className="flex min-h-14 w-full items-center gap-3 px-3.5 py-1.5 text-left outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
                  >
                    <span
                      aria-hidden="true"
                      className={cn("flex size-4 shrink-0 items-center justify-center rounded", on ? "bg-text text-bg" : "ring-1 ring-text-muted ring-inset")}
                    >
                      {on ? <Icon name="check" size="auto" className="size-3" /> : null}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-ui-base text-text">{b.name}</span>
                      <span className="truncate font-mono text-ui-xs text-text-muted">{b.path}</span>
                    </span>
                  </button>
                );
              })}
            </Group>
          </>
        ) : null}
      </div>

      <footer className="flex shrink-0 items-center gap-2 border-t border-sidebar-line py-3.5 pr-5 pl-6">
        <span className="flex flex-1 items-center">
          <StepDots step={step} />
        </span>
        {step === "invite" || step === "connect" ? (
          <Button type="button" variant="quiet" size="compact" data-testid="create-org-skip" onClick={skip} className="mr-1">
            {CREATE_ORG_COPY.skip}
          </Button>
        ) : null}
        {step === "name" ? (
          <Button type="button" variant="secondary" size="sm" data-testid="create-org-cancel" onClick={close} className={dialogFooterButton.secondary}>
            {CREATE_ORG_COPY.cancel}
          </Button>
        ) : step === "done" ? null : (
          <Button type="button" variant="secondary" size="sm" data-testid="create-org-back" onClick={back} className={dialogFooterButton.secondary}>
            {CREATE_ORG_COPY.back}
          </Button>
        )}
        {step === "done" ? (
          <Button type="button" size="sm" data-testid="create-org-open" onClick={create} className={dialogFooterButton.primary}>
            {CREATE_ORG_COPY.open(shown)}
          </Button>
        ) : (
          <Button type="button" size="sm" data-testid="create-org-next" onClick={next} disabled={step === "name" && touched && problem !== null} className={dialogFooterButton.primary}>
            {CREATE_ORG_COPY.next}
          </Button>
        )}
      </footer>
    </div>
  );
}
