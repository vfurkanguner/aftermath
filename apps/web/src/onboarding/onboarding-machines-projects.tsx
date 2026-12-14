import { type CloneFailed, type CloudUsage, type FoundRepo, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, type RefObject, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { BrandLogo } from "@/components/brand-logo";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call, onConnected } from "@/data/connection";
import { addProject, useSidebarError, useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { cloudFailureText, machineSubtitle, parseLimit } from "@/machines/machine-words";
import { RowNote } from "@/settings/row-note";
import { useSignIn } from "@/settings/sign-in-section";
import { boardWorkspaceOf, currentWorkspaceOf, useWorkspaceState, workspaceLetter } from "@/shell/workspace-store";
import { machineGroups, nearFolders, type OrgBoard, otherMachineMeta, projectRows } from "./onboarding-model";
import { Tile } from "./onboarding-steps";

/*
 * Onboarding's machines and projects steps (UI v2, V2OnbMachines and V2OnbProjects). Machines:
 * this Mac, the account's other Macs and Aftermath Cloud as rows of one card (a switch turns the
 * others on), and the cloud's monthly limit in a card of its own. Projects: the git repositories
 * found on this Mac as checkboxes, added together by Continue; a folder chosen or a GitHub
 * repository cloned is added at once. Both act through the same calls as Settings → Machines and
 * the sidebar's Add project; nothing here is required.
 */

const ROW = "min-h-16 rounded-none px-4 py-2 gap-3.5";

/** A machine's 40 px tile (as the agents' rows). */
function MachineTile({ name }: { readonly name: IconName }) {
  return (
    <Tile>
      <Icon name={name} size="lg" />
    </Tile>
  );
}

// ---------------------------------------------------------------- machines

const COPY_THIS_MAC = "This Mac";
const COPY_READY = "Ready";
const COPY_READY_META = (name: string) => `${name} · ready`;
const COPY_OTHERS = "Your other Macs";
const COPY_OTHERS_NONE = "Sign in with the same account on another Mac and it shows up here";
const COPY_OTHERS_LOADING = "Looking for your other Macs…";
const COPY_SIGNED_IN_AS = (email: string) => `Signed in as ${email}`;
const COPY_CLOUD = "Aftermath Cloud";
const COPY_CLOUD_META = "Wakes when your Macs are asleep or busy";
const COPY_CLOUD_META_ORG = (org: string) => `${org}'s cloud · wakes when your Macs are asleep or busy`;
const COPY_CLOUD_TURN_ON = "Turns on a cloud machine for when your Macs are asleep or busy";
const COPY_MANAGE = "Manage it in Settings › Machines";
const COPY_LIMIT = "Monthly cloud limit";
const COPY_LIMIT_META = "New turns wait when it is reached. Change it in Settings › Machines";
const COPY_CLOUD_LIMIT_FIRST = "Set one before the cloud machine turns on: new turns wait when it is reached";
const COPY_CLOUD_TURN_ON_BUTTON = "Turn on";
const COPY_CANCEL = "Cancel";
const COPY_LIMIT_META_ORG =(org: string) => `New turns wait when it is reached. ${org}'s admins can lower it`;

const connectFailure = (error: unknown): string => {
  const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
  return reason === undefined ? MACHINES_COPY.connectFailures.unreachable : MACHINES_COPY.connectFailures[reason];
};

/** Every machine, as Settings → Machines watches them (null until the first answer). */
function useMachines(): readonly Machine[] | null {
  const [machines, setMachines] = useState<readonly Machine[] | null>(null);
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)), []);
  return machines;
}

/** Aftermath Cloud's usage and limits: `undefined` while asking, `null` when this Mac has no cloud (not signed in). */
function useCloudUsage(): readonly [CloudUsage | null | undefined, () => void] {
  const [usage, setUsage] = useState<CloudUsage | null | undefined>(undefined);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetCloudUsage({})).then((r) => {
      if (live) setUsage(r.ok ? r.value : null);
    });
    return () => {
      live = false;
    };
  }, [asked]);
  return [usage, useCallback(() => setAsked((n) => n + 1), [])];
}

/** The words after a machine's kind in the Machines view's subtitle ("" when it has none). */
const subtitleRest = (m: Machine): string => machineSubtitle(m).split(" · ").slice(1).join(" · ");

export function MachinesStep() {
  const machines = useMachines();
  const [usage, reloadUsage] = useCloudUsage();
  const { state: signIn } = useSignIn();
  const workspace = currentWorkspaceOf(useWorkspaceState());
  const org = workspace.organization ? workspace.name : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { thisMac, others, cloud } = machineGroups(machines ?? []);
  const who = (m: Machine) => (signIn.signedIn && signIn.email !== null ? COPY_SIGNED_IN_AS(signIn.email) : MACHINES_COPY.kinds[m.kind]);

  const connect = (m: Machine) => {
    setBusy(m.id);
    setError(null);
    void call((c) => c.ConnectMachine({ machineId: m.id })).then((r) => {
      setBusy(null);
      if (!r.ok) setError(connectFailure(r.error));
    });
  };
  const host = cloud[0] ?? null;
  const limit = usage?.limits.find((l) => l.accountId === null && l.period === "monthly");
  // A cloud machine is billed: the switch first asks for a monthly limit (and says what it costs),
  // and only "Turn on" creates it, with that limit in place.
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState("");
  const parsedLimit = parseLimit(draft);
  const askCloud = () => {
    setError(null);
    setDraft(limit === undefined ? "" : String(limit.limitUsd));
    setConfirming(true);
  };
  const createCloud = async (usd: number) => {
    setBusy("cloud");
    setError(null);
    const set = limit?.limitUsd === usd ? null : await call((c) => c.SetCloudLimit({ period: "monthly", usd }));
    if (set !== null && !set.ok) {
      setBusy(null);
      setError(cloudFailureText(set.error));
      return;
    }
    reloadUsage();
    const r = await call((c) => c.CreateCloudHost({ name: MACHINES_COPY.cloudCreate.namePlaceholder }));
    setBusy(null);
    if (!r.ok) setError(cloudFailureText(r.error));
    else setConfirming(false);
  };
  const cloudMeta =
    usage === null
      ? MACHINES_COPY.usage.unavailable
      : host !== null && subtitleRest(host) !== "" && host.cloud?.state !== "running"
        ? subtitleRest(host)
        : host === null
          ? COPY_CLOUD_TURN_ON
          : org === null
            ? COPY_CLOUD_META
            : COPY_CLOUD_META_ORG(org);

  return (
    <div data-testid="onboarding-step-machines" className="flex flex-col gap-6">
      <SectionGroup>
        <ListItem
          data-testid="onboarding-machine-this-mac"
          className={ROW}
          icon={<MachineTile name="computer" />}
          title={COPY_THIS_MAC}
          meta={COPY_READY_META(thisMac?.name ?? COPY_THIS_MAC)}
          trailing={
            <span className="flex items-center gap-1.5 text-ui-sm text-status-success">
              <Icon name="check" size="sm" />
              {COPY_READY}
            </span>
          }
        />
        {others.length === 0 ? (
          <ListItem
            data-testid="onboarding-machines-none"
            className={ROW}
            icon={<MachineTile name="monitor" />}
            title={COPY_OTHERS}
            meta={machines === null ? COPY_OTHERS_LOADING : COPY_OTHERS_NONE}
          />
        ) : (
          others.map((m) => (
            <ListItem
              key={m.id}
              data-testid="onboarding-machine-row"
              data-kind={m.kind}
              data-connected={m.connected ? "true" : "false"}
              className={ROW}
              icon={<MachineTile name="monitor" />}
              title={m.name}
              meta={otherMachineMeta(m, who(m), subtitleRest(m))}
              trailing={
                // On: this Mac uses it (connected). Turning one off is Settings › Machines' job.
                <Switch
                  data-testid="onboarding-machine-switch"
                  aria-label={m.name}
                  title={m.connected ? COPY_MANAGE : undefined}
                  checked={m.connected}
                  disabled={m.connected || busy !== null}
                  onCheckedChange={(on) => (on ? connect(m) : undefined)}
                />
              }
            />
          ))
        )}
        <ListItem
          data-testid="onboarding-cloud"
          data-available={usage === null ? "false" : "true"}
          className={ROW}
          icon={<MachineTile name="cloud" />}
          title={COPY_CLOUD}
          meta={<span data-testid={usage === null ? "onboarding-cloud-unavailable" : undefined}>{cloudMeta}</span>}
          trailing={
            // On: a cloud host exists. Removing one (its disk goes) stays in Settings › Machines.
            <Switch
              data-testid="onboarding-cloud-switch"
              aria-label={COPY_CLOUD}
              title={host !== null ? COPY_MANAGE : undefined}
              checked={host !== null || confirming}
              disabled={usage == null || host !== null || busy !== null}
              onCheckedChange={(on) => (on ? askCloud() : setConfirming(false))}
            />
          }
        />
      </SectionGroup>
      {confirming && host === null && usage != null ? (
        <div data-testid="onboarding-cloud-confirm" className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5">
          <span className="text-ui-sm text-text-muted">{MACHINES_COPY.cloudCreate.help}</span>
          <label className="flex items-center gap-4">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base text-text">{COPY_LIMIT}</span>
              <span className="text-ui-sm text-text-muted">{COPY_CLOUD_LIMIT_FIRST}</span>
            </span>
            <Input
              data-testid="onboarding-cloud-limit-input"
              inputMode="decimal"
              placeholder="$50"
              className="w-28 font-mono"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button data-testid="onboarding-cloud-cancel" variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirming(false)}>
              {COPY_CANCEL}
            </Button>
            <Button
              data-testid="onboarding-cloud-turn-on"
              variant="default"
              size="sm"
              disabled={busy !== null || typeof parsedLimit !== "number" || parsedLimit <= 0}
              onClick={() => (typeof parsedLimit === "number" ? void createCloud(parsedLimit) : undefined)}
            >
              {busy === "cloud" ? MACHINES_COPY.cloudCreate.creating : COPY_CLOUD_TURN_ON_BUTTON}
            </Button>
          </div>
        </div>
      ) : null}
      {error === null ? null : (
        <RowNote data-testid="onboarding-machines-error" tone="danger">
          {error}
        </RowNote>
      )}
      {usage == null ? null : (
        <div data-testid="onboarding-cloud-limit" className="flex items-center gap-4 rounded-xl border border-border bg-surface px-4 py-3.5">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-ui-base text-text">{COPY_LIMIT}</span>
            <span className="text-ui-sm text-text-muted">{org === null ? COPY_LIMIT_META : COPY_LIMIT_META_ORG(org)}</span>
          </span>
          <span data-testid="onboarding-cloud-limit-value" className="flex h-8 items-center rounded-md bg-bg px-2.5 font-mono text-ui-base text-text ring-1 ring-border">
            {limit === undefined ? MACHINES_COPY.usage.noLimit : `$${limit.limitUsd}`}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- projects

/**
 * The boards organizations share, by repository remote. Shared boards (UI v2 Goal 5) do not
 * publish their repository yet, so none: when they do, their list feeds `projectRows` here and a
 * repository not added yet says which board it joins.
 */
const ORG_BOARDS: ReadonlyArray<OrgBoard> = [];
// Known gap: an added project on an org board shows its badge without "N cards" — the workspace
// snapshot carries no per-board card count yet, and `ORG_BOARDS` (above) is the only source.

const COPY_SEARCHING = "Looking for git repositories…";
const COPY_NO_PROJECT = "No git repositories found. Choose a folder, or clone one from GitHub.";
const COPY_LOCAL_BOARD = "Local board";
const COPY_CARDS = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;
const COPY_JOINS = (org: string) => `Joins ${org} board`;
const COPY_ON_BOARD = (org: string) => `${org} board`;
const COPY_CHOOSE_FOLDER = "Choose a folder";
const COPY_CLONE = "Clone from GitHub";
const COPY_CLONE_PLACEHOLDER = "owner/repo, or its GitHub URL";
const COPY_CLONE_GO = "Clone";
const COPY_CLONING = "Cloning…";
const COPY_CLONE_FAILED: Readonly<Record<CloneFailed["reason"], string>> = {
  invalid: "Type a GitHub repository: owner/repo, or its URL.",
  exists: "A folder of that name is already in your code folder. Choose it with Choose a folder.",
  failed: "Could not clone it. Check the name, and that git can reach GitHub with your account.",
};
const COPY_ADD_FAILED = (path: string) => `Could not add ${path}`;
const COPY_SETUP_NOTE = (name: string) => `${name} has a setup script (`;
const COPY_SETUP_NOTE_END = "). Cloud machines run it before an agent starts";

/** Git repositories on this Mac (null while looking), near the added projects too. */
function useFoundRepos(projectPaths: ReadonlyArray<string> | null): readonly FoundRepo[] | null {
  const [found, setFound] = useState<readonly FoundRepo[] | null>(null);
  // Looked for once the workspace is known (its projects' folders are looked in too), and only once.
  const ready = projectPaths !== null;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void call((c) => c.FindRepos({ near: nearFolders(projectPaths ?? []) })).then((r) => {
      if (live) setFound(r.ok ? r.value : []);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the first known list only
  }, [ready]);
  return found;
}

/** The first added project with a setup script, and the script's first line; null when none has one. */
function useSetupScript(projects: ReadonlyArray<{ readonly id: string; readonly name: string }>): { readonly name: string; readonly script: string } | null {
  const [found, setFound] = useState<{ readonly name: string; readonly script: string } | null>(null);
  const key = projects.map((p) => p.id).join(",");
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const p of projects.slice(0, 8)) {
        const r = await call((c) => c.GetEnvironment({ projectId: p.id }));
        const script = r.ok ? (r.value.setupScript.split("\n").find((l) => l.trim() !== "")?.trim() ?? "") : "";
        if (script !== "") {
          if (live) setFound({ name: p.name, script });
          return;
        }
      }
      if (live) setFound(null);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the projects' ids
  }, [key]);
  return found;
}

/** A checkbox square in the accent fill when checked (design: 18 px, small corners). */
function CheckMark({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-4.5 shrink-0 items-center justify-center rounded-sm",
        checked ? "bg-tint-fill text-tint-foreground" : "ring-2 ring-text-muted ring-inset",
      )}
    >
      {checked ? <Icon name="check" size="auto" className="size-3" /> : null}
    </span>
  );
}

/** An organization's board: its letter tile and words, in the accent (design: "Joins Acme board"). */
function BoardBadge({ org, children }: { readonly org: string; readonly children: ReactNode }) {
  return (
    <span data-testid="onboarding-repo-board" className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-tint/14 px-2 text-ui-xs font-medium text-tint">
      <span
        aria-hidden="true"
        className="flex size-4 items-center justify-center rounded-full bg-linear-to-b from-workspace-tile-from to-workspace-tile-to text-ui-xs font-semibold text-workspace-tile-fg"
      >
        {workspaceLetter({ id: org, name: org, organization: true }, null)}
      </span>
      {children}
    </span>
  );
}

/** Clone from GitHub: a repository name or URL, cloned into the code folder and added. */
function CloneForm({ onDone }: { readonly onDone: () => void }) {
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clone = () => {
    setBusy(true);
    setError(null);
    void call((c) => c.CloneRepo({ repo })).then(async (r) => {
      if (!r.ok) {
        setBusy(false);
        setError(COPY_CLONE_FAILED[(r.error as Partial<CloneFailed> | undefined)?.reason ?? "failed"]);
        return;
      }
      const added = await call((c) => c.AddProject({ path: r.value.path }));
      setBusy(false);
      if (!added.ok) setError(COPY_ADD_FAILED(r.value.path));
      else onDone();
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input
          data-testid="onboarding-clone-input"
          aria-label={COPY_CLONE}
          autoFocus
          className="max-w-90"
          placeholder={COPY_CLONE_PLACEHOLDER}
          value={repo}
          onChange={(e) => {
            setRepo(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && repo.trim() !== "" && !busy) clone();
          }}
        />
        <Button data-testid="onboarding-clone-submit" variant="secondary" size="sm" disabled={busy || repo.trim() === ""} onClick={clone}>
          {busy ? COPY_CLONING : COPY_CLONE_GO}
        </Button>
      </div>
      {error === null ? null : (
        <span data-testid="onboarding-clone-error" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * The projects step. `beforeContinue` is set to add the picked repositories: the frame's Continue
 * runs it first and moves on only when every one was added.
 */
export function ProjectStep({ beforeContinue }: { readonly beforeContinue: RefObject<(() => Promise<boolean>) | null> }) {
  const workspace = useWorkspace();
  const boards = useWorkspaceState();
  const sidebarError = useSidebarError();
  const projects = workspace === null ? null : workspace.projects.map(({ project }) => ({ id: project.id, name: project.name, path: project.path }));
  const found = useFoundRepos(projects === null ? null : projects.map((p) => p.path));
  const setup = useSetupScript(projects ?? []);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = projectRows(projects ?? [], found ?? [], ORG_BOARDS);
  const orgOf = (path: string): string | null => {
    const p = projects?.find((x) => x.path === path);
    if (p === undefined) return null;
    const w = boardWorkspaceOf(boards, p.id);
    return w.organization ? w.name : null;
  };

  const addPicked = useCallback(async (): Promise<boolean> => {
    setError(null);
    for (const path of picked) {
      const r = await call((c) => c.AddProject({ path }));
      if (!r.ok) {
        setError(COPY_ADD_FAILED(path));
        return false;
      }
      setPicked((s) => new Set([...s].filter((p) => p !== path)));
    }
    return true;
  }, [picked]);
  useEffect(() => {
    beforeContinue.current = addPicked;
    return () => {
      beforeContinue.current = null;
    };
  }, [beforeContinue, addPicked]);

  const toggle = (path: string) => setPicked((s) => (s.has(path) ? new Set([...s].filter((p) => p !== path)) : new Set([...s, path])));
  const choose = () => {
    setBusy(true);
    void addProject().finally(() => setBusy(false));
  };
  const shownError = error ?? sidebarError;

  return (
    <div data-testid="onboarding-step-project" className="flex flex-col gap-6">
      {rows.length === 0 ? (
        <RowNote data-testid={found === null ? "onboarding-project-searching" : "onboarding-project-none"}>{found === null ? COPY_SEARCHING : COPY_NO_PROJECT}</RowNote>
      ) : (
        <SectionGroup>
          {rows.map((row) => {
            const checked = row.added || picked.has(row.path);
            const org = row.added ? orgOf(row.path) : row.board;
            return (
              <ListItem
                key={row.path}
                asChild
                data-testid={row.added ? "onboarding-project-row" : "onboarding-repo-row"}
                data-path={row.path}
                data-remote={row.remote ?? undefined}
                className="min-h-15 gap-3.5 rounded-none px-4 py-2"
                icon={<CheckMark checked={checked} />}
                title={row.name}
                meta={<span className="font-mono text-ui-xs">{row.path}</span>}
                trailing={
                  <>
                    {org === null ? <span>{COPY_LOCAL_BOARD}</span> : row.cards === null ? null : <span>{COPY_CARDS(row.cards)}</span>}
                    {org === null ? null : <BoardBadge org={org}>{row.added ? COPY_ON_BOARD(org) : COPY_JOINS(org)}</BoardBadge>}
                  </>
                }
              >
                {/* An added project stays checked: removing one is the sidebar's job, not setup's. */}
                <button type="button" role="checkbox" aria-checked={checked} aria-disabled={row.added} onClick={row.added ? undefined : () => toggle(row.path)} />
              </ListItem>
            );
          })}
          {found === null ? <RowNote data-testid="onboarding-project-searching">{COPY_SEARCHING}</RowNote> : null}
        </SectionGroup>
      )}
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Button data-testid="onboarding-project-add" variant="outline" size="sm" disabled={busy} onClick={choose}>
            <Icon name="folderAdd" size="sm" />
            {COPY_CHOOSE_FOLDER}
          </Button>
          <Button data-testid="onboarding-project-clone" variant="ghost" size="sm" className="text-text-muted" aria-expanded={cloning} onClick={() => setCloning((c) => !c)}>
            <BrandLogo id="github" size="sm" />
            {COPY_CLONE}
          </Button>
        </div>
        {cloning ? <CloneForm onDone={() => setCloning(false)} /> : null}
        {setup === null ? null : (
          <p data-testid="onboarding-project-setup" className="text-ui-sm text-text-muted">
            {COPY_SETUP_NOTE(setup.name)}
            <span className="font-mono">{setup.script}</span>
            {COPY_SETUP_NOTE_END}
          </p>
        )}
      </div>
      {shownError === null ? null : (
        <span data-testid="onboarding-project-error" className="text-ui-sm text-status-danger">
          {shownError}
        </span>
      )}
    </div>
  );
}
