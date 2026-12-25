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
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useBoardSharing } from "@/data/board-sharing";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { moveOrganizationToCloud } from "@/org/create-org";
import { openInviteLink } from "@/org/join-link-sheet";
import { APP_LINK_COPY, openJoinedOrganization } from "@/org/join-link-model";
import { OrgLogoPicker } from "@/org/org-logo-picker";
import { inviteAnswered, openCreateOrganization, openShareProject, useOrgSheets } from "@/org/org-sheets";
import { syncTeams } from "@/org/org-sync";
import { PERSONAL_WORKSPACE, removeOrganization, selectWorkspace, setOrganizationLogo, useWorkspaceState, type Workspace } from "@/shell/workspace-store";
import { CardTile, ConsentLists, InviteLinkRow, JoinWithLink } from "./org-invite-link";
import { RowNote } from "./row-note";
import { closeSettings, selectSettingsTab } from "./settings-store";
import {
  canManageMembers,
  invitedAgo,
  isMe,
  leaveBody,
  leaveStep,
  looksLikeEmail,
  offerableProjects,
  memberName,
  policyRows,
  projectsLine,
  ROLE_MEANING,
  roleChoices,
  roleLabel,
  teamLine,
  teamProjectsOf,
} from "./organization-words";

/*
 * Settings › Organization (UI v2, the Settings tab "org"): the organization's members and their roles (presets of permissions), invites by email
 * with resend and withdraw, the invites waiting for this account with their consent screen
 * (Join / Decline), the projects shared into it and the rules its agents follow (Cloud 4d's policy).
 * Everything comes from the auth Worker as this Mac's Aftermath account; nothing is kept here.
 */

const errorOf = (error: unknown): string =>
  (error as Partial<TeamRequestFailed> | undefined)?.message?.trim() || "Something went wrong. Try again.";

export function OrganizationSection({ policy }: { readonly policy: TeamPolicyView | undefined }) {
  const [view, setView] = useState<TeamsView | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const current = useWorkspaceState().current;
  const { inviteTo } = useOrgSheets();
  const load = useCallback(() => {
    void call((c) => c.GetTeams({})).then((r) => {
      if (r.ok) {
        setView(r.value);
        if (r.value !== null) syncTeams(r.value.teams);
        setLoadError(null);
      } else setLoadError(errorOf(r.error));
    });
  }, []);
  useEffect(load, [load]);

  if (loadError !== null && view === undefined) {
    return (
      <Section data-testid="settings-org" title="Organization">
        <div className="flex items-center gap-3 pr-4">
          <RowNote data-testid="org-error" tone="danger" className="min-w-0 flex-1">
            {loadError}
          </RowNote>
          <Button type="button" size="sm" variant="secondary" data-testid="org-retry" onClick={load}>
            Try again
          </Button>
        </div>
      </Section>
    );
  }
  if (view === undefined) {
    return (
      <Section data-testid="settings-org" title="Organization">
        <RowNote data-testid="org-loading" role="status">
          Reading your organizations…
        </RowNote>
      </Section>
    );
  }
  if (view === null) {
    return (
      <div data-testid="settings-org" className="flex min-h-full flex-col">
        <div data-testid="org-signed-out" className="flex min-h-100 flex-1 flex-col items-center justify-center text-center">
          <span aria-hidden="true" className="flex size-12 items-center justify-center rounded-xl border border-sidebar-line bg-surface text-text">
            <Icon name="organization" size="lg" />
          </span>
          <h3 className="mt-5 text-ui-lg font-semibold text-text">Work on projects with your team</h3>
          <p className="mt-2 max-w-85 text-ui-base text-text-muted">Sign in to create an organization or join the one you were invited to.</p>
          <Button type="button" variant="primary" className="mt-5" data-testid="org-sign-in" onClick={() => selectSettingsTab("accounts")}>
            Sign in
          </Button>
        </div>
        <JoinWithLink
          card
          onLink={(link) => {
            closeSettings();
            openInviteLink(link);
          }}
        />
      </div>
    );
  }
  // The one picked here, else the one an invite was asked for, else the workspace in front.
  const team = [picked, inviteTo, current].map((id) => view.teams.find((t) => t.teamId === id)).find((t) => t !== undefined) ?? view.teams[0];
  const joined = (teamId: string, org: { readonly name: string; readonly logo?: string }) => {
    openJoinedOrganization(teamId, org);
    pushNoticeToast(APP_LINK_COPY.joined(org.name), "done");
    setPicked(teamId);
    load();
  };
  return (
    <div data-testid="settings-org" className="flex flex-col gap-8">
      {loadError === null ? null : (
        // A reload failed: what shows may be out of date.
        <RowNote data-testid="org-error" tone="danger">
          {loadError}
        </RowNote>
      )}
      {view.invites.length === 0 ? null : (
        <Section title="Invitations" grouped={false}>
          <div className="flex flex-col gap-2.5">
            {view.invites.map((invite) => (
              <InviteCard key={invite.inviteId} invite={invite} onJoined={() => joined(invite.teamId, { name: invite.name })} onDeclined={load} />
            ))}
          </div>
        </Section>
      )}
      {team === undefined ? (
        <Section data-testid="org-none" title="Start or join" grouped={false}>
          <div className="flex flex-col gap-2.5">
            <StartCard icon={<Icon name="organization" />} title="Create an organization" note="Name it, invite people, share a project">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="org-create"
                onClick={() => {
                  closeSettings();
                  openCreateOrganization();
                }}
              >
                Create
              </Button>
            </StartCard>
            <JoinWithLink card onJoined={joined} />
          </div>
        </Section>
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
      <GoneOrganizations teams={view.teams} />
      {team === undefined ? null : <JoinWithLink onJoined={joined} />}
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

/**
 * Organizations this Mac still lists that the account is not in (it left, was removed, or another
 * account made them): said, with a way to take them off the workspace menu.
 */
function GoneOrganizations({ teams }: { readonly teams: readonly Team[] }) {
  const gone = useWorkspaceState().organizations.filter((o) => o.id.startsWith("t-") && !teams.some((t) => t.teamId === o.id));
  if (gone.length === 0) return null;
  return (
    <Section data-testid="org-gone" title="No longer yours" description="This account is not in them. Take one off this Mac and its projects go back to Personal">
      {gone.map((org) => (
        <SettingRow
          key={org.id}
          label={org.name}
          aside={
            <Button type="button" size="sm" variant="secondary" data-testid="org-gone-remove" data-workspace-id={org.id} onClick={() => removeOrganization(org.id)}>
              Remove from this Mac
            </Button>
          }
        />
      ))}
    </Section>
  );
}

/** A card of "Invitations" and "Start or join": a tile, a title with a line under it, its actions. */
function StartCard({ icon, title, note, children, ...props }: { readonly icon: ReactNode; readonly title: string; readonly note: ReactNode; readonly children: ReactNode; readonly "data-testid"?: string; readonly "data-invite"?: string }) {
  return (
    <div className="flex min-h-17 items-center gap-3.5 rounded-card border border-sidebar-line bg-surface px-4 py-3" {...props}>
      <CardTile>{icon}</CardTile>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-semibold text-text">{title}</span>
        <span className="truncate text-ui-sm text-text-muted">{note}</span>
      </span>
      <span className="flex shrink-0 items-center gap-3">{children}</span>
    </div>
  );
}

/** An invitation by email: Decline, or Join, which first shows what joining allows and what it does not. */
function InviteCard({ invite, onJoined, onDeclined }: { readonly invite: ReceivedTeamInvite; readonly onJoined: () => void; readonly onDeclined: () => void }) {
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = (accept: boolean) => {
    setBusy(true);
    setError(null);
    void call((c) => c.AnswerTeamInvite({ inviteId: invite.inviteId, accept })).then((r) => {
      setBusy(false);
      if (!r.ok) return setError(errorOf(r.error));
      if (accept) onJoined();
      else {
        pushNoticeToast(`Invitation to ${invite.name} declined.`, "done");
        onDeclined();
      }
    });
  };
  return (
    <>
      <StartCard
        data-testid="org-invite"
        data-invite={invite.inviteId}
        icon={<span className="text-ui-md font-semibold">{invite.name.slice(0, 1).toUpperCase()}</span>}
        title={invite.name}
        note={invite.invitedBy === null ? "You are invited" : `Invited by ${invite.invitedBy}`}
      >
        <Button type="button" size="sm" variant="secondary" data-testid="org-invite-decline" disabled={busy} onClick={() => answer(false)} className="text-text-muted">
          Decline
        </Button>
        <Button type="button" size="sm" variant="primary" data-testid="org-invite-join" disabled={busy} onClick={() => setReading(true)}>
          Join
        </Button>
      </StartCard>
      {error === null || reading ? null : (
        <p data-testid="org-invite-error" role="alert" className="px-1 text-ui-sm text-status-danger">
          {error}
        </p>
      )}
      <Dialog open={reading} onOpenChange={(open) => (open || busy ? undefined : setReading(false))}>
        <DialogContent data-testid="org-invite-consent" data-invite={invite.inviteId} className="sm:max-w-110">
          <DialogHeader>
            <DialogTitle>Join {invite.name}?</DialogTitle>
            <DialogDescription>
              You join as {ROLE_LABELS[invite.role]}
              {invite.invitedBy === null ? "" : `, invited by ${invite.invitedBy}`}
            </DialogDescription>
          </DialogHeader>
          <ConsentLists consent={invite.consent} testId="org-consent" />
          {error === null ? null : (
            <p data-testid="org-invite-error" role="alert" className="text-ui-sm text-status-danger">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" data-testid="org-invite-cancel" disabled={busy} onClick={() => setReading(false)}>
              Cancel
            </Button>
            <Button type="button" variant="primary" data-testid="org-invite-accept" disabled={busy} onClick={() => answer(true)}>
              {busy ? "Joining…" : `Join ${invite.name}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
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
  const [leaving, setLeaving] = useState(false);
  const mine = team.members.find((m) => isMe(m, myEmail));
  const workspaces = useWorkspaceState();
  const projects = useWorkspace()?.projects ?? [];
  // The organization as this Mac's workspace menu knows it (same id, else same name).
  const local = workspaces.organizations.find((o) => o.id === team.teamId) ?? workspaces.organizations.find((o) => o.name === team.name);
  const shared = local === undefined ? [] : projects.filter((p) => workspaces.boards[p.project.id] === local.id);
  const pending = team.invites.filter((i) => i.status === "pending");
  const { inviteTo } = useOrgSheets();
  useEffect(() => {
    // "Invite people" in the workspace menu: the dialog opens as soon as its organization shows.
    if (inviteTo !== team.teamId) return;
    inviteAnswered();
    if (manage) setInviting(true);
    else setError("Only its owners and admins can invite people.");
  }, [inviteTo, team.teamId, manage]);
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  // The cloud organization's logo is the workspace tile's too (sidebar header, workspace menu).
  const localId = local?.id;
  useEffect(() => {
    // A logo removed in the cloud (by any manager) leaves the tile too.
    if (localId !== undefined) setOrganizationLogo(localId, team.logo ?? null);
  }, [localId, team.logo]);
  const canShare = team.permissions.includes("board.manage");
  const share = (projectId?: string) => {
    closeSettings();
    openShareProject({ orgId: team.teamId, ...(projectId === undefined ? {} : { projectId }) });
  };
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
  const act: Act = (run, done) => {
    setError(null);
    setNotice(null);
    void run.then((r) => {
      if (!r.ok) return setError(errorOf(r.error));
      pushNoticeToast(done, "done");
      onChanged();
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
        {mine === undefined ? null : (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-compact" variant="quiet" data-testid="org-menu" aria-label={`More for ${team.name}`}>
                <Icon name="more" size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem data-testid="org-leave" icon="close" variant="destructive" onSelect={() => setLeaving(true)}>
                Leave {team.name}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      <Section
        data-testid="org-members"
        title="Members"
        description="Everyone works on the projects they were given. Each member's agents run on their own machines and accounts"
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
        {manage ? <InviteLinkRow teamId={team.teamId} link={team.inviteLink} onChanged={onChanged} /> : null}
        {notice === null ? null : <RowNote data-testid="org-notice">{notice}</RowNote>}
        {error === null ? null : (
          <RowNote data-testid="org-error" tone="danger">
            {error}
          </RowNote>
        )}
      </Section>

      {pending.length === 0 ? null : (
        <Section data-testid="org-waiting" title="Waiting to join">
          {pending.map((i) => (
            <InvitedRow key={i.inviteId} team={team} invite={i} manage={manage} act={act} confirm={setConfirming} />
          ))}
        </Section>
      )}

      <Section
        data-testid="org-boards"
        title="Projects"
        description="Projects your team works on together. Threads and code stay on each member's machine"
        actions={shared.length === 0 || !canShare ? undefined : <ShareButton onClick={() => share()} />}
      >
        {shared.length === 0 ? (
          <div className="flex min-h-13 items-center gap-3 pr-3.5">
            <RowNote className="min-w-0 flex-1">No projects in {team.name} yet</RowNote>
            {canShare ? <ShareButton onClick={() => share()} /> : null}
          </div>
        ) : (
          shared.map((p) => <SharedProjectRow key={p.project.id} id={p.project.id} name={p.project.name} path={p.project.path} onShare={canShare ? () => share(p.project.id) : undefined} />)
        )}
      </Section>

      <Section data-testid="org-agents" title="Agents" description={`Rules for every agent on ${team.name}'s projects, set by its admins`}>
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
            setError(null);
            setNotice(sent ? null : notSentNote(email));
            if (sent) pushNoticeToast(`Invite sent to ${email}.`, "done");
            onChanged();
          }}
        />
      ) : null}
      {!leaving || mine === undefined ? null : (
        <LeaveDialog
          team={team}
          me={mine}
          projects={shared.length}
          onClose={() => setLeaving(false)}
          onChanged={onChanged}
          onLeft={() => {
            setLeaving(false);
            if (local !== undefined) removeOrganization(local.id);
            pushNoticeToast(`You left ${team.name}.`, "done");
            onChanged();
          }}
        />
      )}
      {confirming === null ? null : (
        <ConfirmDialog
          confirm={confirming}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            act(confirming.run(), confirming.done);
          }}
        />
      )}
    </>
  );
}

/** Runs a change, then says it is done (`done`) or why it is not. */
type Act = (run: Promise<{ readonly ok: boolean; readonly error?: unknown }>, done: string) => void;

function ShareButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <Button type="button" size="sm" variant="secondary" data-testid="org-share-project" onClick={onClick}>
      <Icon name="add" size="sm" />
      Share a project
    </Button>
  );
}

/** A project under the organization on this Mac: shared (how many work on it), or not yet, with Share. */
function SharedProjectRow({ id, name, path, onShare }: { readonly id: string; readonly name: string; readonly path: string; readonly onShare: (() => void) | undefined }) {
  const sharing = useBoardSharing(id);
  const board = sharing?.mode === "shared" ? sharing.board : null;
  return (
    <ListItem
      data-testid="org-board"
      data-project-id={id}
      data-shared={board === null ? "false" : "true"}
      className="min-h-14 px-4"
      icon={<Icon name="folder" />}
      title={name}
      meta={<span className="font-mono">{path}</span>}
      trailing={
        sharing === undefined ? null : board !== null ? (
          `${board.people} ${board.people === 1 ? "person" : "people"}`
        ) : (
          <>
            Only on this Mac
            {onShare === undefined ? null : (
              <Button type="button" size="sm" variant="secondary" data-testid="org-board-share" onClick={onShare}>
                Share
              </Button>
            )}
          </>
        )
      }
    />
  );
}

/** A step that takes someone's access away: said in words and confirmed before it runs. */
interface Confirm {
  readonly title: string;
  readonly body: string;
  readonly action: string;
  /** What the toast says once it ran. */
  readonly done: string;
  readonly run: () => Promise<{ readonly ok: boolean; readonly error?: unknown }>;
}

/** The invite was saved but no email went out (email not set up, sending failed, or already invited). */
const notSentNote = (email: string): string =>
  `Invite saved for ${email}, but no email was sent. Ask them to open Aftermath and sign in with that address to accept it.`;

function ConfirmDialog({ confirm, onClose, onConfirm }: { readonly confirm: Confirm; readonly onClose: () => void; readonly onConfirm: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="org-confirm-dialog" showCloseButton={false} className="sm:max-w-110">
        <DialogHeader>
          <DialogTitle>{confirm.title}</DialogTitle>
          <DialogDescription>{confirm.body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="quiet" size="sm" data-testid="org-confirm-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" data-testid="org-confirm" onClick={onConfirm}>
            {confirm.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Leave the organization; its only owner first says who owns it from then on. */
function LeaveDialog({
  team,
  me,
  projects,
  onClose,
  onChanged,
  onLeft,
}: {
  readonly team: Team;
  readonly me: TeamMember;
  /** How many of its projects this Mac has. */
  readonly projects: number;
  readonly onClose: () => void;
  readonly onChanged: () => void;
  readonly onLeft: () => void;
}) {
  const step = leaveStep(team, me);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leave = async () => {
    setBusy(true);
    setError(null);
    if (step.kind === "choose-owner") {
      const given = await call((c) => c.SetTeamMemberRole({ teamId: team.teamId, accountId: next, role: "owner" }));
      if (!given.ok) {
        setBusy(false);
        return setError(errorOf(given.error));
      }
    }
    const left = await call((c) => c.RemoveTeamMember({ teamId: team.teamId, accountId: me.accountId }));
    setBusy(false);
    if (left.ok) return onLeft();
    setError(errorOf(left.error));
    // A new owner may have been named before this failed: show it, and ask no more.
    onChanged();
  };
  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent data-testid="org-leave-dialog" showCloseButton={false} className="sm:max-w-110">
        <DialogHeader>
          <DialogTitle>Leave {team.name}?</DialogTitle>
          <DialogDescription>{leaveBody(projects)}</DialogDescription>
        </DialogHeader>
        {step.kind === "ready" ? null : (
          <div className="flex flex-col gap-3">
            <p data-testid="org-leave-owner-note" className="flex gap-2.5 rounded-lg bg-s3-fill px-3.5 py-3 text-ui-base text-text">
              <Icon name="info" size="sm" className="mt-0.5 shrink-0 text-text-muted" />
              {step.kind === "alone" ? "You are the only member. Invite someone who can take over first." : "You are the only owner. Choose who takes over first."}
            </p>
            {step.kind === "alone" ? null : (
              <Select value={next} onValueChange={setNext} disabled={busy}>
                <SelectTrigger data-testid="org-leave-new-owner" aria-label="New owner" className="w-full">
                  <SelectValue placeholder="New owner" />
                </SelectTrigger>
                <SelectContent>
                  {step.from.map((m) => (
                    <SelectItem key={m.accountId} value={m.accountId}>
                      {m.email ?? m.accountId}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        )}
        {error === null ? null : (
          <p data-testid="org-leave-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="quiet" size="sm" data-testid="org-leave-cancel" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" data-testid="org-leave-confirm" disabled={busy || step.kind === "alone" || (step.kind === "choose-owner" && next === "")} onClick={() => void leave()}>
            {busy ? "Leaving…" : "Leave"}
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
              onValueChange={(v) => act(call((c) => c.SetTeamMemberRole({ teamId: team.teamId, accountId: member.accountId, role: v as RolePreset })), `${memberName(member, myEmail)} is now ${roleLabel(v as RolePreset)}.`)}
            >
              <SelectTrigger data-testid="org-member-role" aria-label={`Role of ${member.email ?? member.accountId}`} size="sm" className="border-transparent bg-transparent px-2 shadow-none hover:bg-s3-fill">
                <SelectValue placeholder={ROLE_LABELS.custom} />
              </SelectTrigger>
              <SelectContent>
                {choices.map((r) => (
                  <SelectItem key={r} value={r} data-testid={`org-role-${r}`} description={ROLE_MEANING[r]}>
                    {roleLabel(r)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button type="button" size="icon-compact" variant="quiet" data-testid="org-member-menu" aria-label={`More for ${memberName(member, myEmail)}`}>
                  <Icon name="more" size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="org-member-remove"
                  icon="close"
                  variant="destructive"
                  onSelect={() =>
                    confirm({
                      title: `Remove ${memberName(member, myEmail)} from ${team.name}?`,
                      body: "They lose access to its projects right away. Their finished work stays.",
                      action: "Remove",
                      done: `${memberName(member, myEmail)} was removed from ${team.name}.`,
                      run: () => call((c) => c.RemoveTeamMember({ teamId: team.teamId, accountId: member.accountId })),
                    })
                  }
                >
                  Remove from {team.name}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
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
      title={who}
      meta={
        <>
          {invitedAgo(invite.sentAt, Date.now())} as <span data-testid="org-invited-role">{roleLabel(invite.role)}</span> · {projectsLine(invite.permissions, invite.projects)}
        </>
      }
      trailing={
        <>
          {manage && invite.email !== null ? (
            <Button type="button" size="sm" variant="ghost" data-testid="org-invite-resend" onClick={() => act(call((c) => c.ResendTeamInvite({ teamId: team.teamId, inviteId: invite.inviteId })), `Invite sent to ${who} again.`)}>
              Resend
            </Button>
          ) : null}
          {manage ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="org-invite-withdraw"
              onClick={() =>
                confirm({
                  title: `Withdraw the invite to ${who}?`,
                  body: "They can no longer accept it. To invite them again, send a new invite.",
                  action: "Withdraw",
                  done: `The invite to ${who} was withdrawn.`,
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
                <SelectItem key={r} value={r} data-testid={`org-invite-role-${r}`} description={ROLE_MEANING[r]}>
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
