import { ACCOUNTS_COPY, PAIRING_COPY, pairingCopy, type RemoteAccountDevice, type RemoteAccountView, type RemoteAuditEntry, TAILNET_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { MachineTile } from "@/machines/machine-card";
import { ago } from "@/machines/machine-words";
import { RowNote } from "./row-note";

/** The access log shows this many of its newest entries. */
const AUDIT_SHOWN = 50;

const when = (iso: string): string => new Date(iso).toLocaleString();
const dayOf = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

type Project = { readonly id: string; readonly name: string };

/** Who may reach this Mac (`WatchRemoteAccounts`) and its access log, read again on every change the view shows. */
export function useRemoteAccounts(): { readonly accounts: readonly RemoteAccountView[] | null; readonly audit: readonly RemoteAuditEntry[] } {
  const [accounts, setAccounts] = useState<readonly RemoteAccountView[] | null>(null);
  const [audit, setAudit] = useState<readonly RemoteAuditEntry[]>([]);
  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteAccounts({}), (next) =>
          Effect.gen(function* () {
            setAccounts(next);
            const entries = yield* client.ListRemoteAudit({ limit: AUDIT_SHOWN }).pipe(Effect.orElseSucceed(() => []));
            setAudit(entries);
          }),
        ).pipe(Effect.ignore),
      ),
    [],
  );
  return { accounts, audit };
}

/** What a removal takes away: one device, or a person with everything they paired. */
type Removal = { readonly what: "device"; readonly id: string; readonly name: string } | { readonly what: "account"; readonly id: string; readonly name: string };

function RemovalDialog({ removal, onClose }: { readonly removal: Removal | null; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [removal]);
  const person = removal?.what === "account";
  const testId = person ? "remote-account-revoke" : "remote-device-revoke";
  const named = (text: string) => pairingCopy(text, { name: removal?.name ?? "" });
  const go = () => {
    if (removal === null) return;
    setBusy(true);
    setFailed(false);
    void (removal.what === "account" ? call((c) => c.RevokeAccount({ accountId: removal.id })) : call((c) => c.RevokeDevice({ deviceId: removal.id })))
      .then((r) => (r.ok ? onClose() : setFailed(true)))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog open={removal !== null} onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent data-testid="remote-removal-dialog" showCloseButton={false} className="sm:max-w-110">
        <DialogHeader>
          <DialogTitle>{named(person ? ACCOUNTS_COPY.revokeAccountTitle : ACCOUNTS_COPY.revokeDeviceTitle)}</DialogTitle>
          <DialogDescription>{person ? ACCOUNTS_COPY.revokeAccountConfirm : ACCOUNTS_COPY.revokeDeviceConfirm}</DialogDescription>
        </DialogHeader>
        {failed ? (
          <p data-testid="remote-removal-failed" role="alert" className="text-ui-sm text-status-danger">
            {ACCOUNTS_COPY.revokeFailed}
          </p>
        ) : null}
        <DialogFooter>
          <Button data-testid={`${testId}-cancel`} variant="quiet" size="sm" disabled={busy} onClick={onClose}>
            {ACCOUNTS_COPY.cancel}
          </Button>
          <Button data-testid={`${testId}-confirm`} variant="destructive" size="sm" disabled={busy} onClick={go}>
            {person ? ACCOUNTS_COPY.revokeAccount : ACCOUNTS_COPY.revokeDevice}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A device's second line: whose it is, or how it is used. */
const deviceNote = (account: RemoteAccountView, device: RemoteAccountDevice): string => {
  if (account.kind === "person") {
    const line = pairingCopy(ACCOUNTS_COPY.approvedByYou, { device: device.name });
    return account.verified ? line : `${line} · ${PAIRING_COPY.notVerified}`;
  }
  if (device.kind === "phone") return device.notifies === true ? ACCOUNTS_COPY.phoneNotifies : ACCOUNTS_COPY.phone;
  return device.via === "tailnet" ? `${ACCOUNTS_COPY.mac} · ${TAILNET_COPY.viaTailnet}` : ACCOUNTS_COPY.mac;
};

function AccountRows({
  account,
  projects,
  onRemove,
}: {
  readonly account: RemoteAccountView;
  readonly projects: readonly Project[];
  readonly onRemove: (removal: Removal) => void;
}) {
  // Fix round 1 (M5): quick toggles build on each other, never on a stale streamed set. The wanted
  // set is kept here while changes are in flight, and the calls go one after another.
  const wanted = useRef<Set<string> | null>(null);
  const inFlight = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const [, rerender] = useState(0);
  useEffect(() => {
    if (inFlight.current === 0) wanted.current = null;
  }, [account.grants]);
  const granted = wanted.current ?? new Set(account.grants);
  const setGrant = (projectId: string, on: boolean) => {
    const next = new Set(granted);
    if (on) next.add(projectId);
    else next.delete(projectId);
    wanted.current = next;
    inFlight.current += 1;
    rerender((n) => n + 1);
    const projectIds = [...next];
    chain.current = chain.current
      .then(() => call((c) => c.SetGrants({ accountId: account.accountId, projectIds })))
      .finally(() => {
        inFlight.current -= 1;
      });
  };
  const person = account.kind === "person";
  const who = person ? account.email || account.name : "";
  // A person whose last device was removed keeps their row: their projects and Remove are here.
  const devices: readonly (RemoteAccountDevice | null)[] = account.devices.length === 0 && person ? [null] : account.devices;
  return (
    <div data-testid="remote-account" data-account-id={account.accountId} data-kind={account.kind} className="flex flex-col divide-y divide-sidebar-line">
      {devices.map((d) => (
        <div
          key={d?.deviceId ?? "none"}
          {...(d === null ? {} : { "data-testid": "remote-device", "data-device-id": d.deviceId, "data-online": d.online ? "true" : "false" })}
          className="flex min-h-15.5 items-center gap-3.5 px-3.5 py-2.5"
        >
          <MachineTile icon={person ? "account" : d?.kind === "phone" ? "phone" : "monitor"} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span data-testid={person ? "remote-account-email" : "remote-device-name"} className="truncate text-ui-base font-semibold text-text">
              {person ? who : d?.name}
            </span>
            <span data-testid="remote-device-note" className="truncate text-ui-sm text-text-muted">
              {d === null ? ACCOUNTS_COPY.noDevices : deviceNote(account, d)}
            </span>
          </span>
          {d === null ? null : (
            <span data-testid="remote-device-last-seen" className={d.online ? "flex items-center gap-2 text-ui-sm text-text" : "text-ui-sm text-text-muted"}>
              {d.online ? <StatusDot tone="success" /> : null}
              {d.online ? ACCOUNTS_COPY.deviceConnected : d.lastSeenAt === null ? ACCOUNTS_COPY.neverConnected : upperFirst(ago(d.lastSeenAt))}
            </span>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button data-testid="remote-device-more" variant="quiet" size="icon-compact" aria-label={pairingCopy(ACCOUNTS_COPY.more, { name: person ? who : (d?.name ?? "") })}>
                <Icon name="more" size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent data-testid="remote-device-menu" align="end" className="w-64">
              <DropdownMenuLabel className="flex flex-col gap-0.5 font-normal">
                {person ? (
                  <span data-testid="remote-account-name" className="font-medium text-text">
                    {account.name}
                  </span>
                ) : null}
                {person ? <span data-testid="remote-account-verified">{account.verified ? PAIRING_COPY.verifiedByAccount : PAIRING_COPY.notVerified}</span> : null}
                {d === null ? null : <span data-testid="remote-device-paired">{pairingCopy(ACCOUNTS_COPY.pairedOn, { date: dayOf(d.pairedAt) })}</span>}
                {d === null || d.address === null ? null : (
                  <span data-testid="remote-device-address" className="tabular-nums">
                    {d.address}
                  </span>
                )}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {person && projects.length > 0 ? (
                <>
                  <DropdownMenuLabel>{ACCOUNTS_COPY.projectsTheyUse}</DropdownMenuLabel>
                  {projects.map((p) => (
                    <DropdownMenuCheckboxItem
                      key={p.id}
                      data-testid="remote-account-grant"
                      data-project-id={p.id}
                      checked={granted.has(p.id)}
                      onCheckedChange={(on) => setGrant(p.id, on)}
                      // Several projects are ticked in one visit.
                      onSelect={(e) => e.preventDefault()}
                    >
                      {p.name}
                    </DropdownMenuCheckboxItem>
                  ))}
                  <DropdownMenuSeparator />
                </>
              ) : null}
              {d === null ? null : (
                <DropdownMenuItem data-testid="remote-device-revoke" variant="destructive" onSelect={() => onRemove({ what: "device", id: d.deviceId, name: d.name })}>
                  {person ? `${ACCOUNTS_COPY.revokeDevice} ${d.name}` : ACCOUNTS_COPY.revokeDevice}
                </DropdownMenuItem>
              )}
              {person ? (
                <DropdownMenuItem data-testid="remote-account-revoke" variant="destructive" onSelect={() => onRemove({ what: "account", id: account.accountId, name: account.name })}>
                  {ACCOUNTS_COPY.revokeAccount}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ))}
    </div>
  );
}

/**
 * The devices and people that may use this Mac (remote-access spec, "Accounts, devices, grants and
 * revocation"), one row each: connected now or when it last was; the menu holds what a person may
 * use and Remove, asked first. Host only: the RPCs answer this Mac's own window, never a remote one.
 */
export function RemoteDevices({ accounts }: { readonly accounts: readonly RemoteAccountView[] }) {
  const [removal, setRemoval] = useState<Removal | null>(null);
  const workspace = useWorkspace();
  const projects = (workspace?.projects ?? []).map((e) => ({ id: e.project.id, name: e.project.name }));
  const shown = accounts.filter((a) => a.kind === "person" || a.devices.length > 0);
  return (
    <div data-testid="remote-accounts" className="flex flex-col divide-y divide-sidebar-line">
      {shown.length === 0 ? <RowNote>{ACCOUNTS_COPY.noAccounts}</RowNote> : shown.map((a) => <AccountRows key={a.accountId} account={a} projects={projects} onRemove={setRemoval} />)}
      <RemovalDialog
        removal={removal}
        onClose={() => {
          setRemoval(null);
        }}
      />
    </div>
  );
}

/**
 * A row's detail as words (fix round 1, M4): the activity line itself, or the access log's own
 * fields (`projectId` as the project's name when it still exists).
 */
const detailOf = (entry: RemoteAuditEntry, projectNames: ReadonlyMap<string, string>): string => {
  if (entry.kind === "activity") return entry.detail;
  try {
    const parsed = JSON.parse(entry.detail) as Record<string, unknown>;
    return Object.entries(parsed)
      .map(([k, v]) => (k === "projectId" && typeof v === "string" ? (projectNames.get(v) ?? v) : `${k}: ${String(v)}`))
      .join(" · ");
  } catch {
    return entry.detail;
  }
};

/** The access log (`ListRemoteAudit`): when, what, who, and the detail; the newest first. */
export function RemoteAudit({ audit }: { readonly audit: readonly RemoteAuditEntry[] }) {
  const workspace = useWorkspace();
  const projectNames = new Map((workspace?.projects ?? []).map((e) => [e.project.id, e.project.name]));
  if (audit.length === 0) return <RowNote>{ACCOUNTS_COPY.auditEmpty}</RowNote>;
  return audit.map((entry, i) => {
    const who = [entry.accountName, entry.deviceName].filter((x): x is string => x !== null && x !== "").join(" · ");
    const detail = detailOf(entry, projectNames);
    return (
      <div key={`${entry.at}-${entry.kind}-${i}`} data-testid="remote-audit-row" data-kind={entry.kind} className="flex gap-3 px-4 py-2 text-ui-sm text-text-muted">
        <span className="shrink-0 tabular-nums">{when(entry.at)}</span>
        <span className="shrink-0 text-text">{ACCOUNTS_COPY.auditKinds[entry.kind]}</span>
        {who === "" ? null : (
          <span data-testid="remote-audit-who" className="truncate">
            {who}
          </span>
        )}
        {detail === "" ? null : (
          <span data-testid="remote-audit-detail" className="truncate">
            {detail}
          </span>
        )}
      </div>
    );
  });
}
