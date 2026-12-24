import {
  ROLE_LABELS,
  type ReceivedTeamInvite,
  type RolePreset,
  type SentTeamInvite,
  type Team,
  type TeamMember,
  type TeamPolicyView,
  type TeamProject,
  type TeamProjects,
  type TeamRequestFailed,
  type TeamsView,
} from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { moveOrganizationToCloud } from "@/org/create-org";
import { OrgLogoPicker } from "@/org/org-logo-picker";
import { PERSONAL_WORKSPACE, selectWorkspace, setOrganizationLogo, useWorkspaceState, type Workspace } from "@/shell/workspace-store";
import { InviteLinkRow, JoinWithLink } from "./org-invite-link";
import { RowNote } from "./row-note";
import {
  canManageMembers,
  isMe,
  looksLikeEmail,
  offerableProjects,
  memberName,
  policyRows,
  projectsLine,
  roleChoices,
  roleLabel,
  teamLine,
  teamProjectsOf,
} from "./organization-words";

/*
 * Settings › Organization (UI v2, the Settings tab "org"): the organization's members and their roles (presets of permissions), invites by email
 * with resend and withdraw, the invites waiting for this account with their consent screen
 * (Accept / Decline), the boards shared into it and the rules its agents follow (Cloud 4d's policy).
 * Everything comes from the auth Worker as this Mac's Aftermath account; nothing is kept here.
 */

const errorOf = (error: unknown): string =>
  (error as Partial<TeamRequestFailed> | undefined)?.message?.trim() || "Something went wrong. Try again.";

export function OrganizationSection({ policy }: { readonly policy: TeamPolicyView | undefined }) {
  const [view, setView] = useState<TeamsView | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const load = useCallback(() => {
    void call((c) => c.GetTeams({})).then((r) => {
      if (r.ok) {
        setView(r.value);
        setLoadError(null);
      } else setLoadError(errorOf(r.error));
    });
  }, []);
  useEffect(load, [load]);

  if (loadError !== null && view === undefined) {
    return (
      <Section data-testid="settings-org" title="Organization">
        <RowNote data-testid="org-error" tone="danger">
          {loadError}
        </RowNote>
      </Section>
    );
  }
  if (view === undefined) return null;
  if (view === null) {
    return (
      <Section data-testid="settings-org" title="Organization">
        <RowNote data-testid="org-signed-out">Sign in to Aftermath (Settings › Accounts) to see your organizations and invitations.</RowNote>
      </Section>
    );
  }
  const team = view.teams.find((t) => t.teamId === picked) ?? view.teams[0];
  return (
    <div data-testid="settings-org" className="flex flex-col gap-8">
      {loadError === null ? null : (
        // A reload failed: what shows may be out of date.
        <RowNote data-testid="org-error" tone="danger">
          {loadError}
        </RowNote>
      )}
      {view.invites.map((invite) => (
        <InviteConsent key={invite.inviteId} invite={invite} onAnswered={load} />
      ))}
      {team === undefined ? (
        view.invites.length === 0 ? (
          <Section title="Organization">
            <RowNote data-testid="org-none">You are not in an organization yet. Create one from the workspace menu, accept an invitation sent to your email, or join with a link.</RowNote>
          </Section>
        ) : null
      ) : (
        <TeamView key={team.teamId} team={team} teams={view.teams} myEmail={view.email} onPick={setPicked} onChanged={load} policy={policy?.teamId === team.teamId ? policy : undefined} />
      )}
      <LocalOnlyOrganizations
        teams={view.teams}
        onMoved={(teamId) => {
          setPicked(teamId);
          load();
        }}
      />
      <JoinWithLink
        onJoined={(teamId) => {
          setPicked(teamId);
          load();
        }}
      />
    </div>
  );
}

/**
 * UI v3 (P8e): organizations made on this Mac before they lived in the cloud (no cloud organization
 * has their id or name). "Move to the cloud" makes the cloud organization under the same name and
 * logo, as this account, and the workspace (its boards too) takes its id: invites and the invite
 * link then reach it. Nothing changes here when the cloud says no.
 */
function LocalOnlyOrganizations({ teams, onMoved }: { readonly teams: readonly Team[]; readonly onMoved: (teamId: string) => void }) {
  const workspaces = useWorkspaceState();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ readonly id: string; readonly message: string } | null>(null);
  // A cloud organization's id (`t-…`) is never offered, even when its membership is gone or not loaded.
  const local = workspaces.organizations.filter((o) => !o.id.startsWith("t-") && !teams.some((t) => t.teamId === o.id || t.name === o.name));
  if (local.length === 0) return null;
  const move = (org: Workspace) => {
    setBusy(org.id);
    setError(null);
    void moveOrganizationToCloud(org).then((r) => {
      setBusy(null);
      if (r.ok) onMoved(r.teamId);
      else setError({ id: org.id, message: r.message });
    });
  };
  return (
    <Section data-testid="org-local-only" title="On this Mac only" description="Made here before organizations lived in the cloud. Move one to the cloud to invite people to it">
      {local.map((org) => (
        <div key={org.id} data-testid="org-local" data-workspace-id={org.id}>
          <SettingRow
            label={org.name}
            hint="Only this Mac knows it"
            aside={
              <Button type="button" size="sm" variant="secondary" data-testid="org-move-to-cloud" disabled={busy !== null} onClick={() => move(org)}>
                <Icon name="cloud" size="sm" />
                {busy === org.id ? "Moving…" : "Move to the cloud"}
              </Button>
            }
          />
          {error?.id === org.id ? (
            <RowNote data-testid="org-move-error" tone="danger">
              {error.message}
            </RowNote>
          ) : null}
        </div>
      ))}
    </Section>
  );
}

/** The invitee's consent screen: what accepting allows and what it does not, then Accept or Decline. */
function InviteConsent({ invite, onAnswered }: { readonly invite: ReceivedTeamInvite; readonly onAnswered: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = (accept: boolean) => {
    setBusy(true);
    setError(null);
    void call((c) => c.AnswerTeamInvite({ inviteId: invite.inviteId, accept })).then((r) => {
      setBusy(false);
      if (r.ok) onAnswered();
      else setError(errorOf(r.error));
    });
  };
  return (
    <Section
      data-testid="org-invite-consent"
      data-invite={invite.inviteId}
      title={`Invitation to ${invite.name}`}
      description={`${invite.invitedBy ?? "Someone"} invited you as ${ROLE_LABELS[invite.role]}. Nothing changes until you accept.`}
      actions={
        <>
          <Button type="button" size="sm" variant="secondary" data-testid="org-invite-decline" disabled={busy} onClick={() => answer(false)}>
            Decline
          </Button>
          <Button type="button" size="sm" variant="primary" data-testid="org-invite-accept" disabled={busy} onClick={() => answer(true)}>
            Accept
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 px-4 py-3">
        <span className="text-ui-sm text-text-muted">If you accept, you can</span>
        <ul data-testid="org-consent-allows" className="flex flex-col gap-1">
          {invite.consent.allows.map((line) => (
            <li key={line} className="flex items-start gap-2 text-ui-base text-text">
              <Icon name="check" size="sm" className="mt-0.5 shrink-0 text-status-success" />
              {line}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-2 px-4 py-3">
        <span className="text-ui-sm text-text-muted">You cannot</span>
        <ul data-testid="org-consent-denies" className="flex flex-col gap-1">
          {invite.consent.doesNotAllow.map((line) => (
            <li key={line} className="flex items-start gap-2 text-ui-base text-text">
              <Icon name="close" size="sm" className="mt-0.5 shrink-0 text-text-muted" />
              {line}
            </li>
          ))}
        </ul>
      </div>
      {error === null ? null : (
        <RowNote data-testid="org-invite-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}

function TeamView({
  team,
  teams,
  myEmail,
  onPick,
  onChanged,
  policy,
}: {
  readonly team: Team;
  readonly teams: readonly Team[];
  readonly myEmail: string | null;
  readonly onPick: (teamId: string) => void;
  readonly onChanged: () => void;
  readonly policy: TeamPolicyView | undefined;
}) {
  const manage = canManageMembers(team);
  const [inviting, setInviting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirm | null>(null);
  const workspaces = useWorkspaceState();
  const projects = useWorkspace()?.projects ?? [];
  // The organization as this Mac's workspace menu knows it (same id, else same name).
  const local = workspaces.organizations.find((o) => o.id === team.teamId) ?? workspaces.organizations.find((o) => o.name === team.name);
  const shared = local === undefined ? [] : projects.filter((p) => workspaces.boards[p.project.id] === local.id);
  const pending = team.invites.filter((i) => i.status === "pending");
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  // The cloud organization's logo is the workspace tile's too (sidebar header, workspace menu).
  const localId = local?.id;
  useEffect(() => {
    // A logo removed in the cloud (by any manager) leaves the tile too.
    if (localId !== undefined) setOrganizationLogo(localId, team.logo ?? null);
  }, [localId, team.logo]);
  const setLogo = (logo: string | null) => {
    setLogoBusy(true);
    setLogoError(null);
    void call((c) => c.SetTeamLogo({ teamId: team.teamId, logo })).then((r) => {
      setLogoBusy(false);
      if (!r.ok) return setLogoError(errorOf(r.error));
      if (localId !== undefined) setOrganizationLogo(localId, r.value.logo);
      onChanged();
    });
  };
  const act = (run: Promise<{ readonly ok: boolean; readonly error?: unknown }>) => {
    setError(null);
    setNotice(null);
    void run.then((r) => {
      if (r.ok) onChanged();
      else setError(errorOf(r.error));
    });
  };

  return (
    <>
      <div data-testid="org-header" data-team={team.teamId} className="flex items-center gap-3.5">
        <span
          data-testid="org-tile"
          data-logo={team.logo === undefined ? undefined : "true"}
          className="inline-flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-tint-fill text-ui-title font-semibold text-tint-foreground"
        >
          {team.logo === undefined ? team.name.slice(0, 1).toUpperCase() : <img src={team.logo} alt="" draggable={false} className="size-full object-cover" />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span data-testid="org-name" className="truncate text-ui-lg font-semibold text-text">
            {team.name}
          </span>
          <span data-testid="org-line" className="truncate text-ui-sm text-text-muted">
            {teamLine(team)}
          </span>
        </span>
        {manage ? <OrgLogoPicker testId="org-logo" logo={team.logo} busy={logoBusy} error={logoError} onPicked={setLogo} /> : null}
        {teams.length > 1 ? (
          <Select value={team.teamId} onValueChange={onPick}>
            <SelectTrigger data-testid="org-pick" aria-label="Organization" size="sm" className="w-44 shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {teams.map((t) => (
                <SelectItem key={t.teamId} value={t.teamId}>
                  {t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {local === undefined ? null : workspaces.current === local.id ? (
          <Button type="button" size="sm" variant="secondary" data-testid="org-switch" onClick={() => selectWorkspace(PERSONAL_WORKSPACE.id)}>
            <Icon name="move" size="sm" />
            Switch to Personal
          </Button>
        ) : (
          <Button type="button" size="sm" variant="secondary" data-testid="org-switch" onClick={() => selectWorkspace(local.id)}>
            <Icon name="move" size="sm" />
            Switch to {team.name}
          </Button>
        )}
      </div>

      <Section
        data-testid="org-members"
        title="Members"
        description={`Everyone here can join ${team.name}'s boards, each on the projects they were given. Each member's agents run on their own machines and accounts`}
        actions={
          manage ? (
            <Button type="button" size="sm" variant="primary" data-testid="org-invite" onClick={() => setInviting(true)}>
              <Icon name="add" size="sm" />
              Invite
            </Button>
          ) : undefined
        }
      >
        {team.members.map((m) => (
          <MemberRow key={m.accountId} team={team} member={m} me={isMe(m, myEmail)} myEmail={myEmail} manage={manage} act={act} confirm={setConfirming} />
        ))}
        {pending.map((i) => (
          <InvitedRow key={i.inviteId} team={team} invite={i} manage={manage} act={act} confirm={setConfirming} />
        ))}
        {manage ? <InviteLinkRow teamId={team.teamId} link={team.inviteLink} onChanged={onChanged} /> : null}
        {notice === null ? null : <RowNote data-testid="org-notice">{notice}</RowNote>}
        {error === null ? null : (
          <RowNote data-testid="org-error" tone="danger">
            {error}
          </RowNote>
        )}
      </Section>

      <Section data-testid="org-boards" title="Shared boards" description={`Boards that live in ${team.name}. Threads and code stay on each member's machine`}>
        {shared.length === 0 ? (
          <RowNote>No boards shared into {team.name} from this Mac yet. Share a board from its header.</RowNote>
        ) : (
          shared.map((p) => (
            <ListItem
              key={p.project.id}
              data-testid="org-board"
              className="min-h-14 px-4"
              icon={<Icon name="board" />}
              title={p.project.name}
              meta={<span className="font-mono">{p.project.path}</span>}
              trailing={`${p.threads.length} ${p.threads.length === 1 ? "thread" : "threads"}`}
            />
          ))
        )}
      </Section>

      <Section data-testid="org-agents" title="Agents" description={`Rules for every agent on ${team.name}'s boards, set by its admins`}>
        {policy === undefined ? (
          <RowNote>{team.name} sets no rules for agents: they follow each member's own settings.</RowNote>
        ) : (
          policyRows(policy).map((row) => <SettingRow key={row.label} data-testid="org-agent-rule" label={row.label} aside={<span className="text-ui-sm text-text-muted">{row.value}</span>} />)
        )}
      </Section>

      {inviting ? (
        <InviteDialog
          team={team}
          onClose={() => setInviting(false)}
          onSent={(email, sent) => {
            setNotice(sent ? null : notSentNote(email));
            onChanged();
          }}
        />
      ) : null}
      {confirming === null ? null : (
        <ConfirmDialog
          confirm={confirming}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            act(confirming.run());
          }}
        />
      )}
    </>
  );
}

type Act = (run: Promise<{ readonly ok: boolean; readonly error?: unknown }>) => void;

/** A step that takes someone's access away: said in words and confirmed before it runs. */
interface Confirm {
  readonly title: string;
  readonly body: string;
  readonly action: string;
  readonly run: () => Promise<{ readonly ok: boolean; readonly error?: unknown }>;
}

/** The invite was saved but no email went out (email not set up, sending failed, or already invited). */
const notSentNote = (email: string): string =>
  `Invite saved for ${email}, but no email was sent. Ask them to open Aftermath and sign in with that address to accept it.`;

function ConfirmDialog({ confirm, onClose, onConfirm }: { readonly confirm: Confirm; readonly onClose: () => void; readonly onConfirm: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="org-confirm-dialog">
        <DialogHeader>
          <DialogTitle>{confirm.title}</DialogTitle>
          <DialogDescription>{confirm.body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="secondary" data-testid="org-confirm-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="danger" data-testid="org-confirm" onClick={onConfirm}>
            {confirm.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MemberRow({
  team,
  member,
  me,
  myEmail,
  manage,
  act,
  confirm,
}: {
  readonly team: Team;
  readonly member: TeamMember;
  readonly me: boolean;
  readonly myEmail: string | null;
  readonly manage: boolean;
  readonly act: Act;
  readonly confirm: (c: Confirm) => void;
}) {
  const choices = roleChoices(team);
  const editable = manage && !me && (member.role === "custom" || choices.includes(member.role));
  return (
    <ListItem
      data-testid="org-member"
      data-email={member.email ?? ""}
      data-role={member.role}
      className="min-h-14 px-4"
      icon={<Avatar name={member.email ?? member.accountId} seed={member.accountId} size="md" />}
      title={memberName(member, myEmail)}
      meta={<span data-testid="org-member-projects">{projectsLine(member.permissions, member.projects)}</span>}
      trailing={
        editable ? (
          <>
            <Select
              value={member.role === "custom" ? "" : member.role}
              onValueChange={(v) => act(call((c) => c.SetTeamMemberRole({ teamId: team.teamId, accountId: member.accountId, role: v as RolePreset })))}
            >
              <SelectTrigger data-testid="org-member-role" aria-label={`Role of ${member.email ?? member.accountId}`} size="sm" className="w-28">
                <SelectValue placeholder={ROLE_LABELS.custom} />
              </SelectTrigger>
              <SelectContent>
                {choices.map((r) => (
                  <SelectItem key={r} value={r} data-testid={`org-role-${r}`}>
                    {roleLabel(r)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="danger"
              data-testid="org-member-remove"
              onClick={() =>
                confirm({
                  title: `Remove ${memberName(member, myEmail)} from ${team.name}?`,
                  body: `They lose ${team.name}'s boards and every project they were given. To come back they need a new invite, and to accept it again.`,
                  action: "Remove",
                  run: () => call((c) => c.RemoveTeamMember({ teamId: team.teamId, accountId: member.accountId })),
                })
              }
            >
              Remove
            </Button>
          </>
        ) : (
          <span data-testid="org-member-role-label">{roleLabel(member.role)}</span>
        )
      }
    />
  );
}

function InvitedRow({
  team,
  invite,
  manage,
  act,
  confirm,
}: {
  readonly team: Team;
  readonly invite: SentTeamInvite;
  readonly manage: boolean;
  readonly act: Act;
  readonly confirm: (c: Confirm) => void;
}) {
  const who = invite.email ?? invite.accountId ?? "";
  return (
    <ListItem
      data-testid="org-invited"
      data-email={invite.email ?? ""}
      className="min-h-14 px-4"
      icon={<Avatar name={who} seed={invite.inviteId} size="md" />}
      title={
        <span className="flex items-center gap-2">
          {who}
          <span className="text-ui-sm text-text-muted">Invited</span>
        </span>
      }
      meta={projectsLine(invite.permissions, invite.projects)}
      trailing={
        <>
          <span data-testid="org-invited-role">{roleLabel(invite.role)}</span>
          {manage && invite.email !== null ? (
            <Button type="button" size="sm" variant="ghost" data-testid="org-invite-resend" onClick={() => act(call((c) => c.ResendTeamInvite({ teamId: team.teamId, inviteId: invite.inviteId })))}>
              Resend
            </Button>
          ) : null}
          {manage ? (
            <Button
              type="button"
              size="sm"
              variant="danger"
              data-testid="org-invite-withdraw"
              onClick={() =>
                confirm({
                  title: `Withdraw the invite to ${who}?`,
                  body: "They can no longer accept it. To invite them again, send a new invite.",
                  action: "Withdraw",
                  run: () => call((c) => c.WithdrawTeamInvite({ teamId: team.teamId, inviteId: invite.inviteId })),
                })
              }
            >
              Withdraw
            </Button>
          ) : null}
        </>
      }
    />
  );
}

/** Invite by email: a role preset and the projects the person may reach. */
function InviteDialog({ team, onClose, onSent }: { readonly team: Team; readonly onClose: () => void; readonly onSent: (email: string, sent: boolean) => void }) {
  const choices = roleChoices(team);
  // What an invite can give: the projects read from the team's hosts this Mac reaches, and any the
  // team's grants and invites already name (a host asleep now still lists its known projects).
  const [listed, setListed] = useState<TeamProjects | null | undefined>(undefined);
  useEffect(() => {
    void call((c) => c.ListTeamProjects({ teamId: team.teamId })).then((r) => setListed(r.ok ? r.value : null));
  }, [team.teamId]);
  const offered = offerableProjects(listed?.projects ?? [], teamProjectsOf(team));
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<RolePreset>(choices.includes("member") ? "member" : (choices.at(-1) ?? "viewer"));
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyOf = (p: TeamProject) => `${p.hostId}\u0000${p.projectId}`;
  const send = () => {
    if (!looksLikeEmail(email)) return setError("Enter an email address.");
    setBusy(true);
    setError(null);
    const projects = offered.filter((p) => chosen.has(keyOf(p)));
    void call((c) => c.InviteToTeam({ teamId: team.teamId, email: email.trim(), role, projects })).then((r) => {
      setBusy(false);
      if (!r.ok) return setError(errorOf(r.error));
      onSent(email.trim(), r.value.sent);
      onClose();
    });
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="org-invite-dialog">
        <DialogHeader>
          <DialogTitle>Invite to {team.name}</DialogTitle>
          <DialogDescription>They get an email and decide in Aftermath. Nothing is shared until they accept.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <Input
            data-testid="org-invite-email"
            type="email"
            aria-label="Email"
            placeholder="name@company.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(null);
            }}
          />
          <Select value={role} onValueChange={(v) => setRole(v as RolePreset)}>
            <SelectTrigger data-testid="org-invite-role" aria-label="Role" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((r) => (
                <SelectItem key={r} value={r} data-testid={`org-invite-role-${r}`}>
                  {roleLabel(r)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface">
            {listed === undefined && offered.length === 0 ? (
              <RowNote data-testid="org-invite-projects-loading">Reading the projects of {team.name}'s machines…</RowNote>
            ) : offered.length === 0 ? (
              <RowNote data-testid="org-invite-no-projects">
                No projects found on {team.name}'s machines. Add a project on one of them (Settings › Machines › Open), or invite now and give projects later.
              </RowNote>
            ) : (
              offered.map((p) => (
                <SettingRow key={keyOf(p)} label={p.name} data-testid="org-invite-project" data-project={p.projectId}>
                  <Switch
                    checked={chosen.has(keyOf(p))}
                    onCheckedChange={(on) =>
                      setChosen((s) => {
                        const next = new Set(s);
                        if (on) next.add(keyOf(p));
                        else next.delete(keyOf(p));
                        return next;
                      })
                    }
                  />
                </SettingRow>
              ))
            )}
          </div>
          {listed !== undefined && listed !== null && listed.unreachable.length > 0 ? (
            <span data-testid="org-invite-unreachable" className="text-ui-sm text-text-muted">
              Could not read the projects of {listed.unreachable.join(", ")}. Connect from Settings › Machines to offer them.
            </span>
          ) : null}
          {error === null ? null : (
            <span data-testid="org-invite-dialog-error" role="alert" className="text-ui-sm text-status-danger">
              {error}
            </span>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="primary" data-testid="org-invite-send" disabled={busy} onClick={send}>
            Send invite
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
