import { type Diagnosis, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { call, onConnected } from "@/data/connection";
import { AddDeviceDialog } from "@/remote/add-device-dialog";
import type { DevicePath } from "@/remote/add-device-model";
import { RowNote } from "@/settings/row-note";
import { machineSubtitle, primaryAction, routeText, stageTone, stateTone } from "./machine-words";

/*
 * Machines (Cloud 2, spec "UX decisions" 1 and 3): every machine Aftermath can use, in one list —
 * this Mac, other Macs, cloud hosts, own servers — with an honest state, the route in use, health
 * notices and, for a machine that cannot be reached, a staged check that says what to do. Shown in
 * Settings → Machines and from the sidebar's Machines entry.
 */

const failureText = (error: unknown): string => {
  const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
  return reason === undefined ? MACHINES_COPY.connectFailures.unreachable : MACHINES_COPY.connectFailures[reason];
};

/** UI 9: no machine but this Mac yet. */
const MACHINES_EMPTY_TITLE = "Only this Mac so far";
const MACHINES_EMPTY_LINE = "Add another Mac, your own server or a cloud host to run agents there.";

export function MachinesSection() {
  const [machines, setMachines] = useState<readonly Machine[] | null>(null);
  /** UI 14: the one Add a device dialog, open on a path (null: the choice). */
  const [adding, setAdding] = useState<{ readonly initial: DevicePath | null } | null>(null);
  const [diagnosing, setDiagnosing] = useState<Machine | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)), []);

  const connect = useCallback((m: Machine) => {
    setBusy(m.id);
    void call((c) => c.ConnectMachine({ machineId: m.id })).then((r) => {
      setBusy(null);
      setErrors((e) => ({ ...e, [m.id]: r.ok ? "" : failureText(r.error) }));
    });
  }, []);
  const forget = (m: Machine) => void call((c) => c.ForgetHost({ hostId: m.id }));

  return (
    <Section
      data-testid="settings-machines"
      title={MACHINES_COPY.title}
      description={MACHINES_COPY.note}
      actions={
        <Button data-testid="machines-add" variant="secondary" size="sm" onClick={() => setAdding({ initial: null })}>
          <Icon name="add" size="sm" />
          {MACHINES_COPY.add}
        </Button>
      }
    >
      {machines === null ? (
        <RowNote>…</RowNote>
      ) : (
        machines.map((m) => {
          const action = primaryAction(m);
          const error = errors[m.id];
          return (
            <ListItem
              key={m.id}
              data-testid="machine-row"
              data-machine-id={m.id}
              data-kind={m.kind}
              data-state={m.state}
              data-route={m.route ?? "none"}
              className="rounded-none px-4 py-2.5"
              icon={<TintedIcon name={m.kind === "this-mac" || m.kind === "mac" ? "computer" : "cloud"} hue={m.kind === "this-mac" || m.kind === "mac" ? "violet" : "blue"} size="md" />}
              title={
                <span className="flex items-center gap-2">
                  <span data-testid="machine-name" className="truncate">
                    {m.name}
                  </span>
                  <StatusBadge data-testid="machine-state" tone={stateTone(m.state)} dot>
                    {MACHINES_COPY.states[m.state]}
                  </StatusBadge>
                  {m.kind === "this-mac" ? null : (
                    <span data-testid="machine-route" className="text-ui-xs text-text-muted">
                      {routeText(m)}
                    </span>
                  )}
                </span>
              }
              meta={
                <span className="flex flex-col gap-0.5">
                  <span data-testid="machine-subtitle">{machineSubtitle(m)}</span>
                  {m.notices.map((n) => (
                    <span key={n.kind} data-testid="machine-notice" data-kind={n.kind} data-level={n.level} className={n.level === "critical" ? "text-danger" : "text-warn"}>
                      {n.text}
                    </span>
                  ))}
                  {error ? (
                    <span data-testid="machine-error" className="text-danger">
                      {error}
                    </span>
                  ) : null}
                </span>
              }
              trailing={
                <>
                  {action === "open" ? (
                    <Button data-testid="machine-open" variant="secondary" size="sm" onClick={() => void window.aftermathShell?.openRemoteWindow?.(m.id)}>
                      {MACHINES_COPY.open}
                    </Button>
                  ) : null}
                  {action === "connect" ? (
                    <Button data-testid="machine-connect" variant="secondary" size="sm" disabled={busy === m.id} onClick={() => connect(m)}>
                      {MACHINES_COPY.connect}
                    </Button>
                  ) : null}
                  {action === "pair" ? (
                    <Button data-testid="machine-pair" variant="secondary" size="sm" onClick={() => setAdding({ initial: "mac" })}>
                      {MACHINES_COPY.connect}
                    </Button>
                  ) : null}
                  {m.kind === "this-mac" ? null : (
                    <Button data-testid="machine-diagnose" variant="ghost" size="sm" onClick={() => setDiagnosing(m)}>
                      {MACHINES_COPY.diagnose}
                    </Button>
                  )}
                  {m.connected && m.kind !== "this-mac" ? (
                    <Button data-testid="machine-forget" variant="danger" size="sm" onClick={() => forget(m)}>
                      {MACHINES_COPY.forget}
                    </Button>
                  ) : null}
                </>
              }
            />
          );
        })
      )}
      {machines !== null && machines.every((m) => m.kind === "this-mac") ? (
        // UI 9: only this Mac so far: the machines illustration and the way to add one.
        <EmptyState
          data-testid="machines-empty"
          illustration="machines"
          illustrationSize="sm"
          className="py-6"
          title={MACHINES_EMPTY_TITLE}
          description={MACHINES_EMPTY_LINE}
          action={
            <Button data-testid="machines-empty-add" variant="default" size="sm" onClick={() => setAdding({ initial: null })}>
              <Icon name="add" size="sm" />
              {MACHINES_COPY.add}
            </Button>
          }
        />
      ) : null}
      <AddDeviceDialog open={adding !== null} initial={adding?.initial ?? null} onClose={() => setAdding(null)} />
      <DiagnosisDialog machine={diagnosing} onClose={() => setDiagnosing(null)} onForget={(m) => (forget(m), setDiagnosing(null))} />
    </Section>
  );
}

/** The staged check: this device → network → host → Aftermath on the host; an identity change shows both fingerprints. */
export function DiagnosisDialog({ machine, onClose, onForget }: { readonly machine: Machine | null; readonly onClose: () => void; readonly onForget: (m: Machine) => void }) {
  const [result, setResult] = useState<Diagnosis | null>(null);
  const [running, setRunning] = useState(false);
  const run = useCallback((m: Machine) => {
    setRunning(true);
    void call((c) => c.DiagnoseMachine({ machineId: m.id })).then((r) => {
      setRunning(false);
      setResult(r.ok ? r.value : null);
    });
  }, []);
  useEffect(() => {
    setResult(null);
    if (machine !== null) run(machine);
  }, [machine, run]);
  const copy = MACHINES_COPY.diagnosis;
  return (
    <Dialog open={machine !== null} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent data-testid="machine-diagnosis" showCloseButton={false} className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {copy.title}
            {machine === null ? "" : ` · ${machine.name}`}
          </DialogTitle>
        </DialogHeader>
        {result === null ? (
          <p className="text-sm text-text-muted">{copy.running}</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {result.stages.map((s) => (
              <li key={s.stage} data-testid="diagnosis-stage" data-stage={s.stage} data-status={s.status} className="flex flex-col gap-0.5">
                <span className="flex items-center gap-2 text-sm">
                  <StatusBadge tone={stageTone(s)} dot>
                    {copy.stages[s.stage]}
                  </StatusBadge>
                  <span className="text-text">{s.text}</span>
                </span>
                {s.fix === undefined ? null : (
                  <span data-testid="diagnosis-fix" className="pl-2 text-xs text-text-muted">
                    {s.fix}
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}
        {result?.identity == null ? null : (
          <div data-testid="diagnosis-identity" className="flex flex-col gap-1 rounded-md border border-danger/40 p-3 text-sm">
            <span className="font-medium text-danger">{copy.identityTitle}</span>
            <span className="text-xs text-text-muted">{copy.identityNote}</span>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs">
              <span className="text-text-muted">{copy.saved}</span>
              <span data-testid="identity-saved">{result.identity.saved}</span>
              <span className="text-text-muted">{copy.fresh}</span>
              <span data-testid="identity-fresh">{result.identity.fresh}</span>
            </div>
          </div>
        )}
        <DialogFooter>
          {result?.identity != null && machine !== null ? (
            <Button type="button" variant="danger" data-testid="diagnosis-forget" onClick={() => onForget(machine)}>
              {copy.trust}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" data-testid="diagnosis-run" disabled={running || machine === null} onClick={() => machine !== null && run(machine)}>
            {running ? copy.running : copy.run}
          </Button>
          <Button type="button" variant="outline" data-testid="diagnosis-close" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
