import { type CloudUsage, type FoundRepo, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { addProject, useSidebarError, useWorkspace } from "@/data/store";
import { cloudFailureText, limitText, machineSubtitle, parseLimit, primaryAction, stateBadge } from "@/machines/machine-words";
import { RowNote } from "@/settings/row-note";
import { machineGroups, nearFolders, type OrgBoard, projectRows } from "./onboarding-model";

/*
 * Onboarding's machines and projects steps (UI v2 Goal 6, artboards V2OnbMachines and
 * V2OnbProjects). Machines: this Mac, the account's other Macs, and Aftermath Cloud with a monthly
 * spend limit. Projects: the git repositories found on this Mac, added with one click; a repository
 * an organization shares a board for says so and joins that board. Both act through the same calls
 * as Settings → Machines and the sidebar's Add project; nothing here is required.
 */

const ROW = "rounded-none px-4 py-3";

/** A round icon tile at the head of a row (as the other steps' rows). */
function RowIcon({ name }: { readonly name: IconName }) {
  return (
    <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full bg-surface-2 text-text-muted">
      <Icon name={name} size="md" />
    </span>
  );
}

// ---------------------------------------------------------------- machines

const COPY_THIS_MAC = "This Mac";
const COPY_THIS_MAC_META = "Runs your agents now.";
const COPY_READY = "Ready";
const COPY_OTHERS = "Your other Macs";
const COPY_OTHERS_DESCRIPTION = "Signed in to Aftermath with the same account.";
const COPY_OTHERS_NONE = "No other Macs yet. Sign in with the same account on another Mac and it shows up here.";
const COPY_CONNECT = "Connect";
const COPY_CLOUD = "Aftermath Cloud";
const COPY_CLOUD_DESCRIPTION = "A machine that keeps working while this Mac is closed. Billed monthly, never past your limit.";
const COPY_MONTHLY_LIMIT = "Monthly limit";
const COPY_NO_LIMIT_SET = "No limit set: runs never wait for one.";
const COPY_ADD_CLOUD = "Add a cloud host";
const COPY_ADD = "Add";
const COPY_ADDING = "Adding…";
const COPY_LIMIT_INVALID = "Type an amount in dollars, or leave it empty for no limit.";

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

function MachineRow({ machine, error, busy, onConnect }: { readonly machine: Machine; readonly error: string | undefined; readonly busy: boolean; readonly onConnect: () => void }) {
  const badge = stateBadge(machine);
  return (
    <>
      <ListItem
        data-testid="onboarding-machine-row"
        data-kind={machine.kind}
        className={ROW}
        icon={<RowIcon name={machine.kind === "cloud" ? "cloud" : machine.kind === "server" ? "monitor" : "computer"} />}
        title={machine.name}
        meta={machineSubtitle(machine)}
        trailing={
          <>
            <StatusBadge tone={badge.tone} dot>
              {badge.text}
            </StatusBadge>
            {primaryAction(machine) === "connect" ? (
              <Button data-testid="onboarding-machine-connect" variant="secondary" size="sm" disabled={busy} onClick={onConnect}>
                {COPY_CONNECT}
              </Button>
            ) : null}
          </>
        }
      />
      {error === undefined || error === "" ? null : <RowNote tone="danger">{error}</RowNote>}
    </>
  );
}

export function MachinesStep() {
  const machines = useMachines();
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const { thisMac, others, cloud } = machineGroups(machines ?? []);
  const connect = (m: Machine) => {
    setBusy(m.id);
    void call((c) => c.ConnectMachine({ machineId: m.id })).then((r) => {
      setBusy(null);
      setErrors((e) => ({ ...e, [m.id]: r.ok ? "" : connectFailure(r.error) }));
    });
  };
  const row = (m: Machine) => <MachineRow key={m.id} machine={m} error={errors[m.id]} busy={busy === m.id} onConnect={() => connect(m)} />;
  return (
    <div data-testid="onboarding-step-machines" className="flex flex-col gap-6">
      <Section title={COPY_THIS_MAC}>
        <ListItem
          data-testid="onboarding-machine-this-mac"
          className={ROW}
          icon={<RowIcon name="computer" />}
          title={thisMac?.name ?? COPY_THIS_MAC}
          meta={COPY_THIS_MAC_META}
          trailing={
            <StatusBadge tone="success" dot>
              {COPY_READY}
            </StatusBadge>
          }
        />
      </Section>
      <Section title={COPY_OTHERS} description={COPY_OTHERS_DESCRIPTION}>
        {others.length === 0 ? <RowNote data-testid="onboarding-machines-none">{machines === null ? "Loading machines…" : COPY_OTHERS_NONE}</RowNote> : others.map(row)}
      </Section>
      <Section title={COPY_CLOUD} description={COPY_CLOUD_DESCRIPTION}>
        {cloud.map(row)}
        <CloudRows hasHost={cloud.length > 0} />
      </Section>
    </div>
  );
}

/** Aftermath Cloud's monthly limit, and a host added in one click while there is none. */
function CloudRows({ hasHost }: { readonly hasHost: boolean }) {
  const [usage, setUsage] = useState<CloudUsage | null | undefined>(undefined);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => {
    void call((c) => c.GetCloudUsage({})).then((r) => setUsage(r.ok ? r.value : null));
  }, []);
  useEffect(load, [load]);
  if (usage === undefined) return null;
  if (usage === null) return <RowNote data-testid="onboarding-cloud-unavailable">{MACHINES_COPY.usage.unavailable}</RowNote>;

  const current = usage.limits.find((l) => l.accountId === null && l.period === "monthly");
  const parsed = draft === undefined ? undefined : parseLimit(draft);
  const save = () => {
    if (parsed === undefined) {
      setError(COPY_LIMIT_INVALID);
      return;
    }
    setError(null);
    void call((c) => c.SetCloudLimit({ period: "monthly", usd: parsed })).then((r) => {
      if (!r.ok) setError(cloudFailureText(r.error));
      else {
        setDraft(undefined);
        load();
      }
    });
  };
  const create = () => {
    setCreating(true);
    setError(null);
    void call((c) => c.CreateCloudHost({ name: MACHINES_COPY.cloudCreate.namePlaceholder })).then((r) => {
      setCreating(false);
      if (!r.ok) setError(cloudFailureText(r.error));
    });
  };
  return (
    <>
      <ListItem
        data-testid="onboarding-cloud-limit"
        className={ROW}
        icon={<RowIcon name="quota" />}
        title={COPY_MONTHLY_LIMIT}
        meta={current === undefined ? COPY_NO_LIMIT_SET : limitText(current)}
        trailing={
          <>
            <Input
              data-testid="onboarding-cloud-limit-input"
              aria-label={COPY_MONTHLY_LIMIT}
              className="w-28"
              inputMode="decimal"
              placeholder={MACHINES_COPY.usage.noLimit}
              value={draft ?? (current === undefined ? "" : `$${current.limitUsd}`)}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && draft !== undefined) save();
              }}
            />
            <Button data-testid="onboarding-cloud-limit-save" variant="secondary" size="sm" disabled={draft === undefined} onClick={save}>
              {MACHINES_COPY.usage.save}
            </Button>
          </>
        }
      />
      {hasHost ? null : (
        <ListItem
          data-testid="onboarding-cloud-add"
          className={ROW}
          icon={<RowIcon name="cloud" />}
          title={COPY_ADD_CLOUD}
          meta={MACHINES_COPY.cloudCreate.help}
          trailing={
            <Button data-testid="onboarding-cloud-create" variant="secondary" size="sm" disabled={creating} onClick={create}>
              <Icon name="add" size="sm" />
              {creating ? COPY_ADDING : COPY_ADD}
            </Button>
          }
        />
      )}
      {error === null ? null : (
        <RowNote data-testid="onboarding-cloud-error" tone="danger">
          {error}
        </RowNote>
      )}
    </>
  );
}

// ---------------------------------------------------------------- projects

/**
 * The boards organizations share, by repository remote. Shared boards (UI v2 Goal 5) are not in
 * this build yet, so none: when they land, their list feeds `projectRows` here.
 */
const ORG_BOARDS: ReadonlyArray<OrgBoard> = [];

const COPY_FOUND = "Found on this Mac";
const COPY_SEARCHING = "Looking for git repositories…";
const COPY_NO_PROJECT = "No git repositories found. Pick a folder that is one.";
const COPY_ADDED = "Added";
const COPY_ADD_PROJECT = "Add";
const COPY_JOINS = "Joins {org}'s board";
const COPY_ADD_FOLDER = "Add another folder";
const COPY_ADD_FOLDER_FIRST = "Choose a folder";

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

export function ProjectStep() {
  const workspace = useWorkspace();
  const error = useSidebarError();
  const added = workspace === null ? null : workspace.projects.map(({ project }) => ({ name: project.name, path: project.path }));
  const found = useFoundRepos(added === null ? null : added.map((p) => p.path));
  const [busy, setBusy] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const rows = projectRows(added ?? [], found ?? [], ORG_BOARDS);

  const addPath = (path: string) => {
    setBusy(path);
    setAddError(null);
    void call((c) => c.AddProject({ path })).then((r) => {
      setBusy(null);
      if (!r.ok) setAddError(`Could not add ${path}`);
    });
  };
  const pick = () => {
    setBusy("picker");
    void addProject().finally(() => setBusy(null));
  };

  return (
    <div data-testid="onboarding-step-project" className="flex flex-col gap-6">
      <Section
        title={COPY_FOUND}
        actions={
          <Button data-testid="onboarding-project-add" variant={rows.length === 0 ? "default" : "secondary"} size="sm" disabled={busy !== null} onClick={pick}>
            <Icon name="folderAdd" size="sm" />
            {rows.length === 0 ? COPY_ADD_FOLDER_FIRST : COPY_ADD_FOLDER}
          </Button>
        }
      >
        {rows.length === 0 ? (
          found === null ? (
            <RowNote data-testid="onboarding-project-searching">{COPY_SEARCHING}</RowNote>
          ) : (
            <RowNote data-testid="onboarding-project-none">{COPY_NO_PROJECT}</RowNote>
          )
        ) : (
          rows.map((row) => (
            <ListItem
              key={row.path}
              data-testid={row.added ? "onboarding-project-row" : "onboarding-repo-row"}
              data-path={row.path}
              className={ROW}
              icon={<RowIcon name="folder" />}
              title={row.name}
              meta={<span className="truncate font-mono text-ui-xs">{row.remote ?? row.path}</span>}
              trailing={
                <>
                  {row.board === null ? null : (
                    <StatusBadge data-testid="onboarding-repo-board" tone="info">
                      {COPY_JOINS.replace("{org}", row.board)}
                    </StatusBadge>
                  )}
                  {row.added ? (
                    <StatusBadge tone="success" dot>
                      {COPY_ADDED}
                    </StatusBadge>
                  ) : (
                    <Button data-testid="onboarding-repo-add" variant="secondary" size="sm" disabled={busy !== null} onClick={() => addPath(row.path)}>
                      <Icon name="add" size="sm" />
                      {COPY_ADD_PROJECT}
                    </Button>
                  )}
                </>
              }
            />
          ))
        )}
        {rows.length > 0 && found === null ? <RowNote data-testid="onboarding-project-searching">{COPY_SEARCHING}</RowNote> : null}
      </Section>
      {(addError ?? error) === null ? null : (
        <span data-testid="onboarding-project-error" className="text-ui-sm text-status-danger">
          {addError ?? error}
        </span>
      )}
    </div>
  );
}
