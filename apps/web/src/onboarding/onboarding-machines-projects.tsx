import { type FoundRepo, type HostAgentSignIn, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { CloneForm } from "@/components/clone-form";
import { Effect, Stream } from "effect";
import { type ReactNode, type RefObject, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { BrandLogo } from "@/components/brand-logo";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Switch } from "@/components/ui/switch";
import { call, onConnected } from "@/data/connection";
import { addProject, useSidebarError, useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { CloudNotice } from "@/machines/cloud-notice";
import { CloudPromo } from "@/machines/cloud-promo";
import { connectAgentsOn, openCloudWindow, useCloudWindow, useHostAgents } from "@/machines/cloud-setup";
import { MachineStateMark } from "@/machines/machine-card";
import { CONNECTING, machineSubtitle, stateBadge } from "@/machines/machine-words";
import { RowNote } from "@/settings/row-note";
import { useSignIn } from "@/settings/sign-in-section";
import { boardWorkspaceOf, currentWorkspaceOf, useWorkspaceState, workspaceLetter } from "@/shell/workspace-store";
import { machineGroups, nearFolders, type OrgBoard, otherMachineMeta, projectRows } from "./onboarding-model";
import { Chip, Group, GROUP_ROW, ReadyChip, RingArt } from "./onboarding-ui";

/*
 * Onboarding's machines and projects steps (UI v2, V2OnbMachines and V2OnbProjects). Machines:
 * this Mac, the account's other Macs and Aftermath Cloud as rows of one card (a switch turns the
 * others on), and the cloud's monthly limit in a card of its own. Projects: the git repositories
 * found on this Mac as checkboxes, added together by Continue; a folder chosen or a GitHub
 * repository cloned is added at once. Both act through the same calls as Settings → Machines and
 * the sidebar's Add project; nothing here is required.
 */

/** A machine's icon at the head of its row (muted, as the design's group rows). */
function MachineIcon({ name }: { readonly name: IconName }) {
  return <Icon name={name} size="md" className="text-text-muted" />;
}

// ---------------------------------------------------------------- machines

const COPY_THIS_MAC = "This Mac";
const COPY_READY_META = (name: string) => name;
const COPY_OTHERS = "Your other Macs";
const COPY_OTHERS_NONE = "Sign in with the same account on another Mac and it shows up here";
const COPY_OTHERS_LOADING = "Looking for your other Macs…";
const COPY_SIGNED_IN_AS = (email: string) => `Signed in as ${email}`;
const COPY_MANAGE = "Manage it in Settings › Machines";
const COPY_CLOUD = "Aftermath Cloud";
const COPY_CLOUD_READY = "Works when your Macs are asleep or busy";
const COPY_CLOUD_STARTING = "Ready in about a minute. You can continue.";
const COPY_CLOUD_PAY = "Finish paying in your browser";
const COPY_CLOUD_CONTINUE = "Continue";
const COPY_AGENTS = "Connect your agents on your cloud host";
const COPY_AGENTS_DONE = "Your agents are connected on your cloud host";
const COPY_AGENTS_MANAGE = "Manage";
const COPY_AGENTS_SLOW = "Your cloud host doesn’t answer yet. Still trying; you can continue and do this later.";
const AGENTS_SLOW_MS = 20_000;
const COPY_AGENTS_NOTES = {
  connect: "Once, with your own accounts.",
  manage: "New threads can run there.",
  checking: "Checking which agents are signed in…",
  off: "Turn Aftermath Cloud on first.",
  away: "When your cloud host is awake.",
} as const;
const COPY_AGENTS_GO = "Connect";

const connectFailure = (error: unknown): string => {
  const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
  return reason === undefined ? MACHINES_COPY.connectFailures.unreachable : MACHINES_COPY.connectFailures[reason];
};

/** Every machine, as Settings → Machines watches them (null until the first answer). */
export function useMachines(): readonly Machine[] | null {
  const [machines, setMachines] = useState<readonly Machine[] | null>(null);
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)), []);
  return machines;
}

/** The words after a machine's kind in the Machines view's subtitle ("" when it has none). */
const subtitleRest = (m: Machine): string => machineSubtitle(m).split(" · ").slice(1).join(" · ");

/** Whether the cloud host still needs an agent: none is connected there, or the one new threads start with is not. */
export const needsAgents = (agents: readonly HostAgentSignIn[], defaultAgent: string | null): boolean =>
  agents.every((a) => a.signedIn !== true) || agents.some((a) => a.agent === defaultAgent && a.signedIn === false);

/**
 * Where the box that connects agents on the cloud host is: always there with a host, so nobody waits
 * for it to turn up. Its button works once the host said who is signed in (`null`: not yet).
 */
export const agentsBox = (host: Machine, needed: boolean | null): "connect" | "manage" | "checking" | "off" | "away" =>
  host.cloud?.state !== "running" ? "away" : !host.connected ? "off" : needed === null ? "checking" : needed ? "connect" : "manage";

export function MachinesStep() {
  const machines = useMachines();
  const { state: signIn } = useSignIn();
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
  // On: this Mac uses it (connected). Turning one off is Settings › Machines' job.
  const connectSwitch = (m: Machine) => busy === m.id || m.connecting === true ? <MachineStateMark badge={CONNECTING} /> : (
    <Switch
      data-testid="onboarding-machine-switch"
      aria-label={m.name}
      title={m.connected ? COPY_MANAGE : undefined}
      checked={m.connected}
      disabled={m.connected || busy !== null}
      onCheckedChange={(on) => (on ? connect(m) : undefined)}
    />
  );
  const host = cloud[0] ?? null;
  const { bought } = useCloudWindow();
  const up = host !== null && host.connected && host.cloud?.state === "running";
  const [agents, refreshAgents] = useHostAgents(up ? host.id : null);
  /** Null when it could not be read; undefined until then. */
  const [defaultAgent, setDefaultAgent] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetNewChatOptions({})).then((r) => {
      if (live) setDefaultAgent(r.ok ? r.value.defaults.agent : null);
    });
    return () => {
      live = false;
    };
  }, []);
  const box = host === null ? null : agentsBox(host, agents === null || defaultAgent === undefined ? null : needsAgents(agents, defaultAgent));
  // A host that does not answer is asked again; after a while the box says so.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (box !== "checking") return;
    const timer = setTimeout(() => setSlow(true), AGENTS_SLOW_MS);
    return () => clearTimeout(timer);
  }, [box]);
  // Read again when the window that connects them closes.
  useEffect(() => {
    if (bought === null) refreshAgents();
  }, [bought, refreshAgents]);

  return (
    <div data-testid="onboarding-step-machines" className="flex flex-col gap-5">
      <RingArt icon="computer" className="self-center" />
      <Group>
        <ListItem
          data-testid="onboarding-machine-this-mac"
          className={GROUP_ROW}
          icon={<MachineIcon name="computer" />}
          title={COPY_THIS_MAC}
          meta={COPY_READY_META(thisMac?.name ?? COPY_THIS_MAC)}
          trailing={<ReadyChip />}
        />
        {others.length === 0 ? (
          <ListItem
            data-testid="onboarding-machines-none"
            className={GROUP_ROW}
            icon={<MachineIcon name="monitor" />}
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
              className={GROUP_ROW}
              icon={<MachineIcon name="monitor" />}
              title={m.name}
              meta={otherMachineMeta(m, who(m), subtitleRest(m))}
              trailing={connectSwitch(m)}
            />
          ))
        )}
        {host !== null ? (
          <ListItem
            data-testid="onboarding-cloud"
            data-cloud-state={host.cloud?.state}
            className={GROUP_ROW}
            icon={<MachineIcon name="cloud" />}
            title={COPY_CLOUD}
            meta={host.cloud?.state === "waking" ? COPY_CLOUD_STARTING : COPY_CLOUD_READY}
            // One bought elsewhere (another Mac) runs, but nothing here connected to it yet.
            trailing={host.cloud?.state === "running" && !host.connected && host.cloud.held === null ? connectSwitch(host) : <MachineStateMark badge={stateBadge(host)} />}
          />
        ) : bought === null ? null : (
          <ListItem
            data-testid="onboarding-cloud"
            data-cloud-state="buying"
            className={GROUP_ROW}
            icon={<MachineIcon name="cloud" />}
            title={COPY_CLOUD}
            meta={COPY_CLOUD_PAY}
            trailing={
              <Button data-testid="onboarding-cloud-continue" variant="secondary" size="sm" onClick={() => openCloudWindow()}>
                {COPY_CLOUD_CONTINUE}
              </Button>
            }
          />
        )}
      </Group>
      {host === null && bought === null && machines !== null ? <CloudPromo /> : null}
      {host === null || box === null ? null : (
        <CloudNotice
          data-testid="onboarding-cloud-agents"
          data-box={box}
          icon={box === "manage" ? "success" : box === "connect" ? "warning" : box === "checking" ? <Icon name="spinner" size="sm" className="text-text-muted motion-safe:animate-spin" aria-hidden="true" /> : "cloud"}
          title={box === "manage" ? COPY_AGENTS_DONE : COPY_AGENTS}
          note={box === "checking" && slow ? COPY_AGENTS_SLOW : COPY_AGENTS_NOTES[box]}
        >
          <Button data-testid="onboarding-cloud-connect" variant="secondary" size="sm" disabled={box !== "connect" && box !== "manage"} onClick={() => connectAgentsOn(host.id)}>
            {box === "manage" ? COPY_AGENTS_MANAGE : COPY_AGENTS_GO}
          </Button>
        </CloudNotice>
      )}
      {error === null ? null : (
        <RowNote data-testid="onboarding-machines-error" tone="danger">
          {error}
        </RowNote>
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

/** A 16 px checkbox square: filled in the text colour when checked, a ring when not. */
function CheckMark({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn("flex size-4 shrink-0 items-center justify-center rounded", checked ? "bg-text text-bg" : "ring-1 ring-text-muted ring-inset")}
    >
      {checked ? <Icon name="check" size="auto" className="size-3" /> : null}
    </span>
  );
}

/** An organization's board, as a chip: its letter, then the words ("A · Joins Acme board"). */
function BoardBadge({ org, children }: { readonly org: string; readonly children: ReactNode }) {
  return (
    <Chip data-testid="onboarding-repo-board" className="text-text">
      <span aria-hidden="true">{`${workspaceLetter({ id: org, name: org, organization: true }, null)} ·`}</span>
      {children}
    </Chip>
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
    <div data-testid="onboarding-step-project" className="flex flex-col gap-4">
      {rows.length === 0 ? (
        <RowNote data-testid={found === null ? "onboarding-project-searching" : "onboarding-project-none"}>{found === null ? COPY_SEARCHING : COPY_NO_PROJECT}</RowNote>
      ) : (
        <Group>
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
                className={GROUP_ROW}
                icon={<CheckMark checked={checked} />}
                title={row.name}
                meta={<span className="font-mono text-ui-xs">{row.path}</span>}
                trailing={
                  <>
                    {org === null ? <Chip>{COPY_LOCAL_BOARD}</Chip> : row.cards === null ? null : <span>{COPY_CARDS(row.cards)}</span>}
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
        </Group>
      )}
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Button data-testid="onboarding-project-add" variant="outline" size="compact" className="font-semibold" disabled={busy} onClick={choose}>
            <Icon name="folder" size="sm" />
            {COPY_CHOOSE_FOLDER}
          </Button>
          <Button data-testid="onboarding-project-clone" variant="outline" size="compact" className="font-semibold" aria-expanded={cloning} onClick={() => setCloning((c) => !c)}>
            <BrandLogo id="github" size="sm" />
            {COPY_CLONE}
          </Button>
        </div>
        {cloning ? <CloneForm testId="onboarding-clone" className="max-w-90" onDone={() => setCloning(false)} /> : null}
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
