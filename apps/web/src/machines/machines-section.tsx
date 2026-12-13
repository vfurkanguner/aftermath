import { type CloudUsage, type Diagnosis, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { ConnectDialog } from "@/remote/connect-dialog";
import { RowNote } from "@/settings/row-note";
import { canRemoveCloud, cloudFailureText, limitNotices, limitText, machineSubtitle, parseLimit, primaryAction, routeText, stageTone, stateBadge, usageTotals } from "./machine-words";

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
  const [adding, setAdding] = useState(false);
  const [pairing, setPairing] = useState(false);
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
  /** Cloud 3: removing a cloud host takes a second click ("Remove for good"). */
  const [removing, setRemoving] = useState<string | null>(null);
  const removeCloud = useCallback((m: Machine) => {
    setBusy(m.id);
    void call((c) => c.RemoveCloudHost({ machineId: m.id })).then((r) => {
      setBusy(null);
      setRemoving(null);
      setErrors((e) => ({ ...e, [m.id]: r.ok ? "" : cloudFailureText(r.error, "remove") }));
    });
  }, []);
  /** Cloud 3: a person wakes a sleeping cloud host (or retries a failed wake); nothing else does. */
  const wake = useCallback((m: Machine) => {
    setBusy(m.id);
    void call((c) => c.WakeMachine({ machineId: m.id })).then((r) => {
      setBusy(null);
      setErrors((e) => ({ ...e, [m.id]: r.ok ? "" : failureText(r.error) }));
    });
  }, []);

  return (
    <Section
      data-testid="settings-machines"
      title={MACHINES_COPY.title}
      description={MACHINES_COPY.note}
      actions={
        <Button data-testid="machines-add" variant="primary" size="sm" onClick={() => setAdding(true)}>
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
          const badge = stateBadge(m);
          return (
            <ListItem
              key={m.id}
              data-testid="machine-row"
              data-machine-id={m.id}
              data-kind={m.kind}
              data-state={m.state}
              data-cloud-state={m.cloud?.state ?? "none"}
              data-route={m.route ?? "none"}
              className="min-h-17 rounded-none px-4 py-2.5"
              icon={
                // UI v2: the machine's kind in a 36 px tile.
                <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-hover">
                  <Icon name={m.kind === "this-mac" || m.kind === "mac" ? "computer" : "remote"} size="md" />
                </span>
              }
              title={
                <span className="flex items-center gap-2">
                  <span data-testid="machine-name" className="truncate">
                    {m.name}
                  </span>
                  <StatusBadge data-testid="machine-state" tone={badge.tone} dot>
                    {badge.text}
                  </StatusBadge>
                  {m.kind === "this-mac" ? null : (
                    <span data-testid="machine-route" className="font-mono text-ui-xs text-text-muted">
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
                  {limitNotices(m).map((text) => (
                    <span key={text} data-testid="machine-limit" className="text-warn">
                      {text}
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
                    <Button data-testid="machine-open" variant="ghost" size="sm" className="font-normal text-text-muted" onClick={() => void window.aftermathShell?.openRemoteWindow?.(m.id)}>
                      {MACHINES_COPY.open}
                    </Button>
                  ) : null}
                  {action === "connect" ? (
                    <Button data-testid="machine-connect" variant="ghost" size="sm" className="font-normal text-text-muted" disabled={busy === m.id} onClick={() => connect(m)}>
                      {MACHINES_COPY.connect}
                    </Button>
                  ) : null}
                  {action === "wake" || action === "retry" ? (
                    <Button data-testid="machine-wake" variant="ghost" size="sm" className="font-normal text-text-muted" disabled={busy === m.id} onClick={() => wake(m)}>
                      {action === "wake" ? MACHINES_COPY.cloud.wake : MACHINES_COPY.cloud.retry}
                    </Button>
                  ) : null}
                  {action === "pair" ? (
                    <Button data-testid="machine-pair" variant="ghost" size="sm" className="font-normal text-text-muted" onClick={() => setPairing(true)}>
                      {MACHINES_COPY.connect}
                    </Button>
                  ) : null}
                  {m.kind === "this-mac" ? null : (
                    <Button data-testid="machine-diagnose" variant="ghost" size="sm" className="font-normal text-text-muted" onClick={() => setDiagnosing(m)}>
                      {MACHINES_COPY.diagnose}
                    </Button>
                  )}
                  {/* "Remove for good" stays on the row after Remove in the menu: the second click. */}
                  {removing === m.id && canRemoveCloud(m) ? (
                    <Button
                      data-testid="machine-remove-cloud"
                      variant="danger"
                      size="sm"
                      disabled={busy === m.id}
                      title={MACHINES_COPY.removeCloudNote}
                      onClick={() => removeCloud(m)}
                    >
                      {MACHINES_COPY.removeCloudConfirm}
                    </Button>
                  ) : null}
                  {(canRemoveCloud(m) && removing !== m.id) || (m.connected && m.kind !== "this-mac") ? (
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <Button data-testid="machine-more" aria-label={`More for ${m.name}`} variant="ghost" size="icon-xs" className="text-text-muted">
                          <Icon name="more" size="sm" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {canRemoveCloud(m) && removing !== m.id ? (
                          <DropdownMenuItem data-testid="machine-remove-cloud" variant="destructive" title={MACHINES_COPY.removeCloudNote} onSelect={() => setRemoving(m.id)}>
                            {MACHINES_COPY.removeCloud}
                          </DropdownMenuItem>
                        ) : null}
                        {m.connected && m.kind !== "this-mac" ? (
                          <DropdownMenuItem data-testid="machine-forget" variant="destructive" onSelect={() => forget(m)}>
                            {MACHINES_COPY.forget}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </>
              }
            />
          );
        })
      )}
      {machines?.some((m) => m.kind === "cloud") ? <CloudUsageSection /> : null}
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
            <Button data-testid="machines-empty-add" variant="default" size="sm" onClick={() => setAdding(true)}>
              <Icon name="add" size="sm" />
              {MACHINES_COPY.add}
            </Button>
          }
        />
      ) : null}
      <AddMachineDialog open={adding} onClose={() => setAdding(false)} onPairMac={() => (setAdding(false), setPairing(true))} />
      <ConnectDialog open={pairing} onClose={() => setPairing(false)} onPaired={() => setPairing(false)} />
      <DiagnosisDialog machine={diagnosing} onClose={() => setDiagnosing(null)} onForget={(m) => (forget(m), setDiagnosing(null))} />
    </Section>
  );
}

type AddChoice = "cloud" | "server" | "mac";

/** "Add a machine": a cloud host (placeholder until Cloud 3), an own server (its pair link), another Mac. */
export function AddMachineDialog({ open, onClose, onPairMac }: { readonly open: boolean; readonly onClose: () => void; readonly onPairMac: () => void }) {
  const [choice, setChoice] = useState<AddChoice | null>(null);
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) {
      setChoice(null);
      setLink("");
      setError(null);
    }
  }, [open]);
  const pick = (c: AddChoice) => (c === "mac" ? onPairMac() : setChoice(c));
  const addServer = () => {
    setBusy(true);
    setError(null);
    void call((c) => c.AddServer({ link })).then((r) => {
      setBusy(false);
      if (r.ok) onClose();
      else setError(failureText(r.error));
    });
  };
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent data-testid="add-machine-dialog" showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{MACHINES_COPY.addTitle}</DialogTitle>
          <DialogDescription>{MACHINES_COPY.note}</DialogDescription>
        </DialogHeader>
        {choice === null ? (
          <ul className="flex flex-col gap-1">
            {(["cloud", "server", "mac"] as const).map((c) => (
              <li key={c}>
                <button
                  type="button"
                  data-testid={`add-machine-${c}`}
                  onClick={() => pick(c)}
                  className="flex w-full flex-col rounded-md bg-surface-2 px-3 py-2 text-left text-sm text-text outline-none hover:bg-border focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span>{MACHINES_COPY.addOptions[c].label}</span>
                  <span className="text-xs text-text-muted">{MACHINES_COPY.addOptions[c].note}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : choice === "cloud" ? (
          <CreateCloudHost onCreated={onClose} />
        ) : (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-text-muted">{MACHINES_COPY.serverLinkLabel}</span>
            <div className="flex gap-2">
              <Input
                data-testid="add-server-link"
                value={link}
                placeholder={MACHINES_COPY.serverLinkPlaceholder}
                spellCheck={false}
                onChange={(e) => {
                  setLink(e.target.value);
                  setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && link.trim() !== "") addServer();
                }}
              />
              <Button type="button" data-testid="add-server-go" disabled={busy || link.trim() === ""} onClick={addServer}>
                {MACHINES_COPY.connect}
              </Button>
            </div>
            <span className="text-xs text-text-muted">{MACHINES_COPY.serverLinkHelp}</span>
            {error === null ? null : (
              <span data-testid="add-server-error" className="text-xs text-danger">
                {error}
              </span>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="add-machine-close" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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

/** Cloud 3: one click (and a name) makes a cloud host for this Mac's account. */
function CreateCloudHost({ onCreated }: { readonly onCreated: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    setBusy(true);
    setError(null);
    void call((c) => c.CreateCloudHost({ name: name.trim() === "" ? MACHINES_COPY.cloudCreate.namePlaceholder : name.trim() })).then((r) => {
      setBusy(false);
      if (r.ok) onCreated();
      else setError(cloudFailureText(r.error));
    });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-text-muted">{MACHINES_COPY.cloudCreate.nameLabel}</span>
      <div className="flex gap-2">
        <Input
          data-testid="add-cloud-name"
          value={name}
          placeholder={MACHINES_COPY.cloudCreate.namePlaceholder}
          maxLength={100}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) create();
          }}
        />
        <Button type="button" data-testid="add-cloud-create" disabled={busy} onClick={create}>
          {busy ? MACHINES_COPY.cloudCreate.creating : MACHINES_COPY.cloudCreate.create}
        </Button>
      </div>
      <span className="text-xs text-text-muted">{MACHINES_COPY.cloudCreate.help}</span>
      {error === null ? null : (
        <span data-testid="add-cloud-error" className="text-xs text-danger">
          {error}
        </span>
      )}
    </div>
  );
}

const PERIODS = ["daily", "weekly", "monthly"] as const;

/** Cloud 3: this month's usage of the account's cloud hosts, and its spend limits. */
function CloudUsageSection() {
  const [usage, setUsage] = useState<CloudUsage | null | undefined>(undefined);
  const [drafts, setDrafts] = useState<Partial<Record<(typeof PERIODS)[number], string>>>({});
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void call((c) => c.GetCloudUsage({})).then((r) => setUsage(r.ok ? r.value : null));
  }, []);
  useEffect(load, [load]);
  if (usage === undefined) return null;
  if (usage === null) return <RowNote data-testid="cloud-usage-unavailable">{MACHINES_COPY.usage.unavailable}</RowNote>;
  const own = (p: (typeof PERIODS)[number]) => usage.limits.find((l) => l.accountId === null && l.period === p);
  const save = (p: (typeof PERIODS)[number]) => {
    const value = parseLimit(drafts[p] ?? "");
    if (value === undefined) return;
    setError(null);
    void call((c) => c.SetCloudLimit({ period: p, usd: value })).then((r) => {
      if (!r.ok) setError((r.error as { message?: string } | undefined)?.message?.trim() || MACHINES_COPY.usage.unavailable);
      else {
        setDrafts((d) => ({ ...d, [p]: undefined }));
        load();
      }
    });
  };
  return (
    <div data-testid="cloud-usage" className="flex flex-col gap-2 border-t border-border px-4 py-3">
      <span className="text-sm text-text">{MACHINES_COPY.usage.title}</span>
      <span className="text-xs text-text-muted">{MACHINES_COPY.usage.note}</span>
      <dl className="grid grid-cols-4 gap-2">
        {usageTotals(usage).map((t) => (
          <div key={t.label} data-testid="cloud-usage-total" className="flex flex-col">
            <dt className="text-xs text-text-muted">{t.label}</dt>
            <dd className="text-sm text-text">{t.value}</dd>
          </div>
        ))}
      </dl>
      <span className="mt-1 text-sm text-text">{MACHINES_COPY.usage.limitsTitle}</span>
      <span className="text-xs text-text-muted">{MACHINES_COPY.usage.limitsNote}</span>
      {PERIODS.map((p) => {
        const current = own(p);
        const draft = drafts[p];
        const parsed = draft === undefined ? undefined : parseLimit(draft);
        return (
          <div key={p} data-testid="cloud-limit" data-period={p} className="flex items-center gap-2">
            <span className="w-24 text-xs text-text-muted">{MACHINES_COPY.usage.periods[p]}</span>
            <Input
              data-testid="cloud-limit-input"
              className="w-28"
              inputMode="decimal"
              placeholder={MACHINES_COPY.usage.noLimit}
              value={draft ?? (current === undefined ? "" : String(current.limitUsd))}
              onChange={(e) => setDrafts((d) => ({ ...d, [p]: e.target.value }))}
            />
            <Button type="button" size="sm" variant="secondary" data-testid="cloud-limit-save" disabled={draft === undefined || parsed === undefined} onClick={() => save(p)}>
              {MACHINES_COPY.usage.save}
            </Button>
            {current === undefined ? null : (
              <span data-testid="cloud-limit-state" className={current.reached ? "text-xs text-danger" : "text-xs text-text-muted"}>
                {limitText(current)}
              </span>
            )}
          </div>
        );
      })}
      {error === null ? null : (
        <span data-testid="cloud-limit-error" className="text-xs text-danger">
          {error}
        </span>
      )}
    </div>
  );
}
