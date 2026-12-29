import "./cloud-window.css";
import { type HostGithubState, useHostGithub } from "./use-host-github";
import { HOST_GITHUB_COPY, type Diagnosis, type HostAgentSignIn, type HostHealth, type Machine, MACHINES_COPY, SIGN_IN_COPY } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { Progress } from "@/components/ui/progress";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { agentAuthLine } from "@/settings/agent-account-section";
import { packageOf, useCloudBilling } from "./cloud-billing";
import { CloudNotice } from "./cloud-notice";
import { AddHoursDialog } from "./cloud-package";
import { autoAddLine, canRemove, canRemoveCloud, canSleepCloud, capabilitiesLine, checksItself, limitNotices, machineSubtitle, type Meter, metersOf, primaryAction, routeText, specsLine, stageTitle, stateBadge, type StateBadge, TONE_TEXT, dayOf } from "./machine-words";

/*
 * One machine in Settings › Machines: what it is, its state in words, what to do with it, and under
 * that how busy it is (this Mac, while it is the only one) or why it cannot be reached.
 */

export interface MachineActions {
  readonly open: () => void;
  readonly connect: () => void;
  readonly wake: () => void;
  readonly pair: () => void;
  readonly refresh: () => void;
  readonly forget: () => void;
  readonly remove: () => void;
  readonly sleepCloud: () => void;
  readonly removeCloud: () => void;
  /** Buys a package for a cloud host whose package ended. */
  readonly buy: () => void;
  readonly signIn: (agent: HostAgentSignIn["agent"]) => void;
}

/** A machine's kind (or a way to add one) in a 36 px tile; `lg` 44 px. */
export function MachineTile({ icon, size = "md" }: { readonly icon: IconName; readonly size?: "md" | "lg" }) {
  return (
    <span aria-hidden="true" className={cn("flex shrink-0 items-center justify-center rounded-lg border border-sidebar-line bg-surface-2 text-text", size === "lg" ? "size-11" : "size-9")}>
      <Icon name={icon} size={size === "lg" ? "lg" : "md"} />
    </span>
  );
}

const ICON: Readonly<Record<Machine["kind"], IconName>> = { "this-mac": "computer", mac: "monitor", cloud: "cloud", server: "server" };

export function MachineCard({
  machine: m,
  health,
  busy,
  error,
  signedInAt,
  on,
}: {
  readonly machine: Machine;
  /** This Mac's own load, shown as meters; null: not shown. */
  readonly health: HostHealth | null;
  readonly busy: boolean;
  readonly error: string;
  readonly signedInAt: number;
  readonly on: MachineActions;
}) {
  const action = primaryAction(m);
  const badge = stateBadge(m);
  const meters = health === null ? [] : metersOf(health, m.capabilities?.testSlots ?? null);
  // A machine that was reached before and does not answer checks itself; any other checks when asked.
  const [asked, setAsked] = useState(false);
  const checking = asked || checksItself(m);
  // The meters already say memory and load.
  const notices = m.notices.filter((n) => meters.length === 0 || (n.kind !== "memory" && n.kind !== "overload"));
  const mine = m.kind === "this-mac";
  const act = (testId: string, label: string, run: () => void) => (
    <Button data-testid={testId} variant="quiet" size="row" disabled={busy} onClick={run}>
      {label}
    </Button>
  );
  return (
    <div
      data-testid="machine-row"
      data-machine-id={m.id}
      data-kind={m.kind}
      data-state={m.state}
      data-cloud-state={m.cloud?.state ?? "none"}
      data-route={m.route ?? "none"}
      className="overflow-hidden rounded-card border border-sidebar-line bg-surface"
    >
      <div className={cn("flex items-center gap-3.5 px-3.5", meters.length > 0 ? "min-h-19 py-3" : "min-h-17 py-2.5")}>
        <MachineTile icon={ICON[m.kind]} size={meters.length > 0 ? "lg" : "md"} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-ui-sm text-text-muted">
          <span className="flex min-w-0 items-baseline gap-2">
            <span data-testid="machine-name" className="truncate text-ui-base font-semibold text-text">
              {m.name}
            </span>
            {meters.length > 0 ? <span data-testid="machine-subtitle">{machineSubtitle(m)}</span> : null}
          </span>
          {meters.length > 0 ? (
            m.capabilities === undefined ? null : (
              <Specs machine={m} />
            )
          ) : (
            <span className="truncate">
              <span data-testid="machine-subtitle">{machineSubtitle(m)}</span>
              {m.capabilities === undefined || !(mine || m.connected) ? null : (
                <>
                  {" · "}
                  <Specs machine={m} />
                </>
              )}
              {m.route === null ? null : (
                <>
                  {" · "}
                  <span data-testid="machine-route">{routeText(m)}</span>
                </>
              )}
            </span>
          )}
          {/* How its agents sign in (its Settings › Agent account); a needed sign-in is a notice below. */}
          {m.agentAuth === undefined || m.agentAuth.state === "needed" ? null : (
            <span data-testid="machine-agent-auth" data-method={m.agentAuth.method ?? "none"} data-state={m.agentAuth.state}>
              {agentAuthLine(m.agentAuth)}
            </span>
          )}
          {/* AFT-645: each agent's sign-in there, with a link sign-in for one signed out. */}
          {(m.kind === "server" || (m.kind === "cloud" && m.cloud?.state === "running")) && m.connected ? <MachineAgentSignIns machine={m} refreshKey={signedInAt} onSignIn={on.signIn} /> : null}
          {notices.map((n) => (
            <span key={n.kind} data-testid="machine-notice" data-kind={n.kind} data-level={n.level} className={n.level === "critical" ? "text-status-danger" : "text-status-warning"}>
              {n.text}
            </span>
          ))}
          {limitNotices(m).map((text) => (
            <span key={text} data-testid="machine-limit" className="text-status-warning">
              {text}
            </span>
          ))}
          {error === "" ? null : (
            <span data-testid="machine-error" role="alert" className="text-status-danger">
              {error}
            </span>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {action === "open" ? act("machine-open", MACHINES_COPY.open, on.open) : null}
          {action === "connect" ? act("machine-connect", busy ? MACHINES_COPY.connecting : MACHINES_COPY.connect, on.connect) : null}
          {action === "wake" ? act("machine-wake", MACHINES_COPY.cloud.wake, on.wake) : null}
          {action === "pair" ? act("machine-pair", MACHINES_COPY.connect, on.pair) : null}
        </span>
        <MachineStateMark badge={badge} />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button data-testid="machine-more" aria-label={`More for ${m.name}`} variant="quiet" size="icon-compact">
              <Icon name="more" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {mine || checking ? null : (
              <DropdownMenuItem data-testid="machine-diagnose" icon="activity" onSelect={() => setAsked(true)}>
                {MACHINES_COPY.diagnose}
              </DropdownMenuItem>
            )}
            {mine || m.connected ? (
              <DropdownMenuItem data-testid="machine-refresh-capabilities" icon="refresh" onSelect={on.refresh}>
                {MACHINES_COPY.refreshCapabilities}
              </DropdownMenuItem>
            ) : null}
            {canSleepCloud(m) ? (
              <DropdownMenuItem data-testid="machine-sleep-cloud" icon="asleep" onSelect={on.sleepCloud}>
                {MACHINES_COPY.sleepCloud}
              </DropdownMenuItem>
            ) : null}
            {canRemove(m) ? (
              <DropdownMenuItem data-testid="machine-remove" icon="delete" variant="destructive" onSelect={on.remove}>
                {MACHINES_COPY.remove}
              </DropdownMenuItem>
            ) : null}
            {m.connected && !mine && !canRemove(m) ? (
              <DropdownMenuItem data-testid="machine-forget" icon="close" variant="destructive" onSelect={on.forget}>
                {MACHINES_COPY.forget}
              </DropdownMenuItem>
            ) : null}
            {canRemoveCloud(m) ? (
              <DropdownMenuItem data-testid="machine-remove-cloud" icon="delete" variant="destructive" onSelect={on.removeCloud}>
                {MACHINES_COPY.removeCloud}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {m.kind === "cloud" ? <CloudStrip machine={m} busy={busy} on={on} /> : null}
      {meters.length > 0 ? <Meters meters={meters} /> : null}
      {checking ? <MachineChecks machine={m} onForget={on.forget} {...(asked ? { onClose: () => setAsked(false) } : {})} /> : null}
    </div>
  );
}

/** A machine's state: its icon in the state's colour, then the word. */
export function MachineStateMark({ badge }: { readonly badge: StateBadge }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-ui-sm text-text">
      <Icon name={badge.icon} size="sm" className={cn(TONE_TEXT[badge.tone], badge.motion === "spin" && "motion-safe:animate-spin", badge.motion === "rise" && "cloud-rise")} />
      <span data-testid="machine-state" data-tone={badge.tone}>
        {badge.text}
      </span>
    </span>
  );
}

/** What a cloud host needs from its owner, with the button that does it; or that it is on its way. */
function CloudStrip({ machine: m, busy, on }: { readonly machine: Machine; readonly busy: boolean; readonly on: MachineActions }) {
  const [adding, setAdding] = useState(false);
  const cloud = m.cloud;
  const teamId = cloud?.teamId ?? undefined;
  const billing = useCloudBilling(teamId);
  const pack = packageOf(billing, m.id);
  const offer = pack === null ? undefined : billing?.offers[pack.size];
  const copy = MACHINES_COPY.cloud;
  if (cloud == null) return null;
  const strip = (id: string, tone: "warning" | "danger", title: string, note: string | undefined, action: { readonly label: string; readonly run: () => void } | null) => (
    <CloudNotice data-testid="machine-strip" key={id} tone={tone} title={title} note={note} className="mx-2.5 mb-2.5">
      {action === null ? null : (
        <Button data-testid={id} variant="secondary" size="compact" disabled={busy} onClick={action.run}>
          {action.label}
        </Button>
      )}
    </CloudNotice>
  );
  if (cloud.state === "waking") return <Progress value={null} tone="neutral" aria-label={copy.ready} className="mx-3.5 mb-3 h-0.75 w-auto" />;
  if (cloud.state === "wake_failed") return strip("machine-wake", "danger", copy.wakeFailed, cloud.detail ?? undefined, { label: copy.retry, run: on.wake });
  if (cloud.state === "failed") return strip("machine-remove-failed", "danger", copy.createFailed, copy.createFailedNote, { label: copy.remove, run: on.removeCloud });
  if (cloud.held === "package") return strip("machine-buy", "warning", copy.noPackage, copy.noPackageNote, billing?.canPay === true ? { label: MACHINES_COPY.package.buyAgain, run: on.buy } : null);
  if (cloud.held !== "hours") return null;
  const canAdd = billing?.canPay === true && pack !== null && offer !== undefined && pack.adds.length > 0;
  const date = pack === null ? "" : dayOf(pack.renewsAt);
  return (
    <>
      {strip("machine-add-hours", "warning", copy.noHours, pack === null || offer === undefined ? undefined : autoAddLine(canAdd ? copy.noHoursAdd : copy.noHoursAsk, offer).replace("{date}", date), canAdd ? { label: MACHINES_COPY.package.add, run: () => setAdding(true) } : null)}
      {canAdd ? <AddHoursDialog open={adding} pack={pack} offer={offer} teamId={teamId} onClose={() => setAdding(false)} /> : null}
    </>
  );
}

/** "10 cores · 24 GB · macOS 26.5"; everything it can run is its tooltip. */
function Specs({ machine }: { readonly machine: Machine }) {
  const c = machine.capabilities!;
  return (
    <span data-testid="machine-capabilities" data-os={c.os} title={capabilitiesLine(c)}>
      {specsLine(c)}
    </span>
  );
}

function Meters({ meters }: { readonly meters: readonly Meter[] }) {
  return (
    <div data-testid="machine-meters" className="flex divide-x divide-sidebar-line border-t border-sidebar-line">
      {meters.map((meter) => (
        <div key={meter.label} data-testid="machine-meter" data-meter={meter.label} className="flex min-w-0 flex-1 flex-col gap-2 px-4 py-3.5 text-ui-sm text-text-muted">
          <span className="flex items-center justify-between gap-2">
            {meter.label}
            <span className="font-semibold text-text">{meter.value}</span>
          </span>
          <Progress value={meter.share * 100} tone={meter.high ? "danger" : "neutral"} aria-label={`${meter.label}: ${meter.value}`} className="h-1" />
          <span className="truncate">{meter.note}</span>
        </div>
      ))}
    </div>
  );
}

/** The staged check: this Mac → the network → the machine → Aftermath on it; an identity change shows both fingerprints. */
function MachineChecks({ machine, onForget, onClose }: { readonly machine: Machine; readonly onForget: () => void; readonly onClose?: () => void }) {
  const [result, setResult] = useState<Diagnosis | null>(null);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(true);
  const id = machine.id;
  const run = useCallback(() => {
    setRunning(true);
    void call((c) => c.DiagnoseMachine({ machineId: id })).then((r) => {
      setRunning(false);
      setFailed(!r.ok);
      if (r.ok) setResult(r.value);
    });
  }, [id]);
  useEffect(run, [run]);
  const copy = MACHINES_COPY.diagnosis;
  const line = (icon: ReactNode, text: string, more: string | null, fix?: string) => (
    <>
      <span className="flex h-5 shrink-0 items-center">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-text">
        {text}
        {more === null ? null : <span className="text-ui-sm text-text-muted">{more}</span>}
      </span>
      {fix === undefined ? null : (
        <span data-testid="diagnosis-fix" className="max-w-1/2 text-right text-ui-sm text-text-muted">
          {fix}
        </span>
      )}
    </>
  );
  return (
    <div data-testid="machine-diagnosis" data-running={running ? "true" : undefined} className="flex flex-col gap-3 border-t border-sidebar-line px-4 py-3.5">
      {result === null ? (
        <p role="status" className="text-ui-sm text-text-muted">
          {failed ? copy.failed : copy.running}
        </p>
      ) : (
        <ol className="flex flex-col gap-3">
          {result.stages
            // What could not be checked because an earlier step failed says nothing new.
            .filter((s) => s.status !== "skipped")
            .map((s) => (
              <li key={s.stage} data-testid="diagnosis-stage" data-stage={s.stage} data-status={s.status} title={s.text} className="flex items-start gap-3 text-ui-base">
                {line(
                  <Icon name={s.status === "ok" ? "check" : "close"} size="sm" className={s.status === "ok" ? "text-status-success" : "text-status-danger"} />,
                  stageTitle(s, machine),
                  s.status === "ok" || stageTitle(s, machine) === s.text ? null : s.text,
                  s.fix,
                )}
              </li>
            ))}
        </ol>
      )}
      {result?.identity == null ? null : (
        <div data-testid="diagnosis-identity" className="flex flex-col gap-1.5 rounded-lg border border-status-danger/40 p-3 text-ui-sm">
          <span className="font-medium text-status-danger">{copy.identityTitle}</span>
          <span className="text-text-muted">{copy.identityNote}</span>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-ui-xs">
            <span className="text-text-muted">{copy.saved}</span>
            <span data-testid="identity-saved">{result.identity.saved}</span>
            <span className="text-text-muted">{copy.fresh}</span>
            <span data-testid="identity-fresh">{result.identity.fresh}</span>
          </div>
        </div>
      )}
      <span className="flex items-center gap-2">
        <Button type="button" variant="chip" size="sm" data-testid="diagnosis-run" disabled={running} onClick={run}>
          <Icon name="refresh" size="sm" />
          {running ? copy.running : copy.run}
        </Button>
        {result?.identity == null ? null : (
          <Button type="button" variant="danger" size="sm" data-testid="diagnosis-forget" onClick={onForget}>
            {copy.trust}
          </Button>
        )}
        {onClose === undefined ? null : (
          <Button type="button" variant="quiet" size="sm" data-testid="diagnosis-close" onClick={onClose}>
            {copy.hide}
          </Button>
        )}
      </span>
    </div>
  );
}

/** AFT-645: a server's agents, each signed in or not there, with "Sign in" for one signed out. */
function MachineAgentSignIns({ machine, refreshKey, onSignIn }: { readonly machine: Machine; readonly refreshKey: number; readonly onSignIn: (agent: HostAgentSignIn["agent"]) => void }) {
  const [rows, setRows] = useState<ReadonlyArray<HostAgentSignIn> | null>(null);
  useEffect(() => {
    let alive = true;
    void call((c) => c.GetHostAgentSignIns({ hostId: machine.id })).then((r) => {
      if (alive && r.ok) setRows(r.value);
    });
    return () => {
      alive = false;
    };
  }, [machine.id, refreshKey]);
  const github = useHostGithub(machine.kind === "cloud" ? machine.id : null);
  if (rows === null) return null;
  return (
    <span data-testid="machine-agent-sign-ins" className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      {rows.map((r) => (
        <span key={r.agent} data-testid="machine-agent-sign-in" data-agent={r.agent} data-signed-in={r.signedIn === null ? "unknown" : String(r.signedIn)} className="flex items-center gap-1">
          {SIGN_IN_COPY.agentLabel[r.agent]}: {r.signedIn === null ? SIGN_IN_COPY.unknown : r.signedIn ? SIGN_IN_COPY.signedIn : SIGN_IN_COPY.signedOut}
          {r.signedIn === false ? (
            <Button data-testid="machine-agent-sign-in-start" variant="link" size="sm" className="h-auto p-0 text-ui-xs" onClick={() => onSignIn(r.agent)}>
              Sign in
            </Button>
          ) : null}
        </span>
      ))}
      <MachineGithub github={github} />
    </span>
  );
}

/** GitHub on the owner's own cloud host, beside its agents. */
function MachineGithub({ github }: { readonly github: HostGithubState }) {
  const { now, busy } = github;
  if (now === null || now.state === "unavailable") return null;
  const connected = now.state === "connected";
  return (
    <span data-testid="machine-github" data-state={busy ? "busy" : now.state} className="flex items-center gap-1">
      {HOST_GITHUB_COPY.label}: {connected ? SIGN_IN_COPY.signedIn : SIGN_IN_COPY.signedOut}
      <Button data-testid="machine-github-change" variant="link" size="sm" className="h-auto p-0 text-ui-xs" disabled={busy} onClick={connected ? github.disconnect : github.connect}>
        {connected ? HOST_GITHUB_COPY.disconnect : HOST_GITHUB_COPY.connect}
      </Button>
      {now.failure === undefined || busy ? null : (
        <span role="alert" className="text-status-danger">
          {HOST_GITHUB_COPY.failures[now.failure]}
        </span>
      )}
    </span>
  );
}
