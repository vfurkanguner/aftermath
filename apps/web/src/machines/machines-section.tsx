import { type CloudUsage, type HostHealth, type Machine, MACHINES_COPY, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { call, onConnected } from "@/data/connection";
import { AddDeviceDialog } from "@/remote/add-device-dialog";
import type { DevicePath } from "@/remote/add-device-model";
import { RowNote } from "@/settings/row-note";
import { AgentSignInDialog, type AgentSignInTarget } from "./agent-sign-in-dialog";
import { CloudBalanceSection } from "./cloud-balance";
import { MachineCard, MachineTile } from "./machine-card";
import { type LeavingMachine, MachineLeaveDialog } from "./machine-leave-dialog";
import { RemoveSshHostDialog, SshHostsSection } from "./ssh-hosts-section";
import { limitText, parseLimit, usageTotals } from "./machine-words";

/*
 * Machines (Cloud 2, spec "UX decisions" 1 and 3): every machine Aftermath can use, a card each —
 * this Mac, other Macs, cloud hosts, own servers — with an honest state and, for a machine that
 * cannot be reached, a staged check that says what to do. While there is only this Mac, its card
 * shows how busy it is and the ways to add another follow. Shown in Settings → Machines and from
 * the sidebar's Machines entry.
 */

const failureText = (error: unknown): string => {
  const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
  return reason === undefined ? MACHINES_COPY.connectFailures.unreachable : MACHINES_COPY.connectFailures[reason];
};

/** This Mac's memory and load are read again this often while its card shows them. */
const HEALTH_MS = 5_000;

/** The ways to add a machine, shown while there is only this Mac. */
const WAYS: readonly { readonly path: DevicePath; readonly icon: IconName; readonly label: string; readonly note: string }[] = [
  { path: "mac", icon: "computer", ...MACHINES_COPY.ways.mac },
  { path: "server", icon: "server", ...MACHINES_COPY.ways.server },
  { path: "cloud", icon: "cloud", ...MACHINES_COPY.ways.cloud },
];

const useThisMacHealth = (on: boolean): HostHealth | null => {
  const [health, setHealth] = useState<HostHealth | null>(null);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const read = () =>
      void call((c) => c.GetHostHealth({})).then((r) => {
        if (alive && r.ok) setHealth(r.value);
      });
    read();
    const timer = setInterval(read, HEALTH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [on]);
  return health;
};

export function MachinesSection() {
  const [machines, setMachines] = useState<readonly Machine[] | null>(null);
  /** UI 14: the one Add a device dialog, open on a path (null: the choice). */
  const [adding, setAdding] = useState<{ readonly initial: DevicePath | null } | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  /** The machine being forgotten or removed: asked first, in words. */
  const [leaving, setLeaving] = useState<LeavingMachine | null>(null);
  /** AFT-645: an agent's link sign-in on one of the owner's servers; `signedInAt` re-reads the rows after one. */
  const [signingIn, setSigningIn] = useState<AgentSignInTarget | null>(null);
  const [signedInAt, setSignedInAt] = useState(0);

  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)), []);
  /** AFT-647: the machines that are SSH hosts (machine id → alias): their Forget asks about the server there. */
  const [sshAliases, setSshAliases] = useState<Readonly<Record<string, string>>>({});
  const [removingSsh, setRemovingSsh] = useState<string | null>(null);
  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchSshHosts({}), (l) =>
          Effect.sync(() => setSshAliases(Object.fromEntries(l.hosts.flatMap((h) => (h.machineId === null ? [] : [[h.machineId, h.alias]]))))),
        ).pipe(Effect.ignore),
      ),
    [],
  );

  /** Runs a machine's action: its card says when it failed; `done` says when it worked. */
  const run = useCallback((m: Machine, work: Promise<{ readonly ok: boolean; readonly error?: unknown }>, done?: string) => {
    setBusy(m.id);
    setErrors((e) => ({ ...e, [m.id]: "" }));
    void work.then((r) => {
      setBusy(null);
      if (!r.ok) setErrors((e) => ({ ...e, [m.id]: failureText(r.error) }));
      else if (done !== undefined) pushNoticeToast(done, "done");
    });
  }, []);
  const alone = machines !== null && machines.every((m) => m.kind === "this-mac");
  const health = useThisMacHealth(alone);

  return (
    <div data-testid="settings-machines" className="flex flex-col gap-8">
      <Section
        title={MACHINES_COPY.yours}
        grouped={false}
        actions={
          alone || machines === null ? undefined : (
            <Button data-testid="machines-add" variant="chip" size="sm" onClick={() => setAdding({ initial: null })}>
              <Icon name="add" size="sm" />
              {MACHINES_COPY.addShort}
            </Button>
          )
        }
      >
        <div className="flex flex-col gap-2.5">
          {machines === null ? (
            <RowNote role="status">{MACHINES_COPY.loading}</RowNote>
          ) : (
            machines.map((m) => (
              <MachineCard
                key={m.id}
                machine={m}
                health={m.kind === "this-mac" && alone ? health : null}
                busy={busy === m.id}
                error={errors[m.id] ?? ""}
                signedInAt={signedInAt}
                on={{
                  open: () => void window.aftermathShell?.openRemoteWindow?.(m.id),
                  connect: () => run(m, call((c) => c.ConnectMachine({ machineId: m.id })), `${m.name} is connected.`),
                  // Cloud 3: a person wakes a sleeping cloud host (or retries a failed wake); nothing else does.
                  wake: () => run(m, call((c) => c.WakeMachine({ machineId: m.id }))),
                  pair: () => setAdding({ initial: "mac" }),
                  refresh: () => run(m, call((c) => c.RefreshMachineCapabilities({ machineId: m.id })), MACHINES_COPY.refreshed.replace("{name}", m.name)),
                  forget: () => (sshAliases[m.id] === undefined ? setLeaving({ machine: m, how: "forget" }) : setRemovingSsh(sshAliases[m.id]!)),
                  remove: () => (sshAliases[m.id] === undefined ? setLeaving({ machine: m, how: "remove" }) : setRemovingSsh(sshAliases[m.id]!)),
                  removeCloud: () => setLeaving({ machine: m, how: "remove-cloud" }),
                  signIn: (agent) => setSigningIn({ hostId: m.id, machine: m.name, agent }),
                }}
              />
            ))
          )}
        </div>
      </Section>
      {alone ? (
        <Section data-testid="machines-empty" title={MACHINES_COPY.add}>
          {WAYS.map((w) => (
            <ListItem
              key={w.path}
              className="min-h-15 gap-3.5 rounded-none px-3.5 py-2.5 *:data-[slot=list-item-text]:gap-0.5"
              icon={<MachineTile icon={w.icon} />}
              title={<span className="font-semibold">{w.label}</span>}
              meta={w.note}
              trailing={
                <Button data-testid={`machines-add-${w.path}`} aria-label={`${MACHINES_COPY.addShort} ${w.label}`} variant="secondary" size="sm" onClick={() => setAdding({ initial: w.path })}>
                  {MACHINES_COPY.addShort}
                </Button>
              }
            />
          ))}
        </Section>
      ) : null}
      <CloudBalanceSection />
      {[...new Set((machines ?? []).flatMap((m) => m.cloud?.teamId ?? []))].map((teamId) => (
        <CloudBalanceSection key={teamId} teamId={teamId} />
      ))}
      {machines?.some((m) => m.kind === "cloud") ? <CloudUsageSection /> : null}
      {/* AFT-525: the SSH hosts this Mac knows; a connected one is also a machine above. */}
      <SshHostsSection />
      <AddDeviceDialog open={adding !== null} initial={adding?.initial ?? null} onClose={() => setAdding(null)} />
      <RemoveSshHostDialog alias={removingSsh} onClose={() => setRemovingSsh(null)} />
      <AgentSignInDialog target={signingIn} onClose={() => setSigningIn(null)} onDone={() => setSignedInAt(Date.now())} />
      <MachineLeaveDialog leaving={leaving} onClose={() => setLeaving(null)} />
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
  if (usage === null) {
    return (
      <Section title={MACHINES_COPY.usage.title}>
        <RowNote data-testid="cloud-usage-unavailable">{MACHINES_COPY.usage.unavailable}</RowNote>
      </Section>
    );
  }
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
    <Section data-testid="cloud-usage" title={MACHINES_COPY.usage.title} description={MACHINES_COPY.usage.note}>
      <div className="flex flex-col gap-2 px-4 py-3">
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
    </Section>
  );
}
