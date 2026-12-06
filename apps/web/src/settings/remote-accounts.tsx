import {
  ACCOUNTS_COPY,
  PAIRING_COPY,
  pairingCopy,
  type RemoteAccountView,
  type RemoteAuditEntry,
  TAILNET_COPY,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { ActionButton } from "./controls";

/** The access log shows this many of its newest entries. */
const AUDIT_SHOWN = 50;

const when = (iso: string | null): string => (iso === null ? ACCOUNTS_COPY.never : new Date(iso).toLocaleString());

/** A confirmation in place of an action: the question, Confirm and Cancel. */
function ConfirmRow({ testId, question, onConfirm, onCancel }: { readonly testId: string; readonly question: string; readonly onConfirm: () => void; readonly onCancel: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <span className="text-xs text-danger">{question}</span>
      <ActionButton testId={`${testId}-confirm`} danger onClick={onConfirm}>
        {ACCOUNTS_COPY.confirm}
      </ActionButton>
      <ActionButton testId={`${testId}-cancel`} onClick={onCancel}>
        {ACCOUNTS_COPY.cancel}
      </ActionButton>
    </div>
  );
}

/** An action that asks first. */
function GuardedAction({ testId, label, question, onConfirm }: { readonly testId: string; readonly label: string; readonly question: string; readonly onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  return asking ? (
    <ConfirmRow
      testId={testId}
      question={question}
      onConfirm={() => {
        setAsking(false);
        onConfirm();
      }}
      onCancel={() => setAsking(false)}
    />
  ) : (
    <ActionButton testId={testId} danger onClick={() => setAsking(true)}>
      {label}
    </ActionButton>
  );
}

function DeviceRow({ device }: { readonly device: RemoteAccountView["devices"][number] }) {
  return (
    <div data-testid="remote-device" data-device-id={device.deviceId} data-online={device.online ? "true" : "false"} className="flex items-center justify-between gap-3 py-1.5">
      <div className="flex min-w-0 flex-col">
        <div className="flex items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", device.online ? "bg-ok" : "bg-text-muted/40")} />
          <span data-testid="remote-device-name" className="truncate text-[13px] text-text">
            {device.name}
          </span>
          <span data-testid="remote-device-online" className="text-xs text-text-muted">
            {device.online ? ACCOUNTS_COPY.online : ACCOUNTS_COPY.offline}
          </span>
          {device.address === null ? null : (
            <span data-testid="remote-device-address" className="text-xs text-text-muted tabular-nums">
              {device.address}
            </span>
          )}
          {device.via === "tailnet" ? (
            <span data-testid="remote-device-via" className="text-xs text-text-muted">
              {TAILNET_COPY.viaTailnet}
            </span>
          ) : null}
        </div>
        <div className="flex gap-3 text-xs text-text-muted">
          <span data-testid="remote-device-paired">{pairingCopy(ACCOUNTS_COPY.pairedOn, { date: when(device.pairedAt) })}</span>
          <span data-testid="remote-device-last-seen">{pairingCopy(ACCOUNTS_COPY.lastSeen, { date: device.online ? ACCOUNTS_COPY.online : when(device.lastSeenAt) })}</span>
        </div>
      </div>
      <GuardedAction
        testId="remote-device-revoke"
        label={ACCOUNTS_COPY.revokeDevice}
        question={pairingCopy(ACCOUNTS_COPY.revokeDeviceConfirm, { name: device.name })}
        onConfirm={() => void call((c) => c.RevokeDevice({ deviceId: device.deviceId }))}
      />
    </div>
  );
}

function AccountBlock({ account, projects }: { readonly account: RemoteAccountView; readonly projects: readonly { readonly id: string; readonly name: string }[] }) {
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
  return (
    <div data-testid="remote-account" data-account-id={account.accountId} data-kind={account.kind} className="flex flex-col gap-1 px-4 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span data-testid="remote-account-name" className="truncate text-[13px] font-medium text-text">
            {account.name}
          </span>
          <div className="flex flex-wrap gap-x-2 text-xs text-text-muted">
            <span data-testid="remote-account-email">{account.email}</span>
            <span data-testid="remote-account-verified">{account.verified ? PAIRING_COPY.verifiedByGoogle : PAIRING_COPY.notVerified}</span>
            <span data-testid="remote-account-kind">{account.kind === "owner" ? ACCOUNTS_COPY.owner : PAIRING_COPY.anotherPerson}</span>
          </div>
        </div>
        <GuardedAction
          testId="remote-account-revoke"
          label={ACCOUNTS_COPY.revokeAccount}
          question={pairingCopy(ACCOUNTS_COPY.revokeAccountConfirm, { name: account.name })}
          onConfirm={() => void call((c) => c.RevokeAccount({ accountId: account.accountId }))}
        />
      </div>
      {account.kind === "person" ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {projects.map((p) => (
            <label key={p.id} className="flex items-center gap-1.5 text-xs text-text">
              <input
                type="checkbox"
                data-testid="remote-account-grant"
                data-project-id={p.id}
                checked={granted.has(p.id)}
                onChange={(e) => setGrant(p.id, e.currentTarget.checked)}
              />
              {p.name}
            </label>
          ))}
        </div>
      ) : null}
      <div className="flex flex-col divide-y divide-border">
        {account.devices.map((d) => (
          <DeviceRow key={d.deviceId} device={d} />
        ))}
      </div>
    </div>
  );
}

/** One access-log line: when, what, who (the account's stored name when it is still listed), and the detail. */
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

function AuditRow({ entry, projectNames }: { readonly entry: RemoteAuditEntry; readonly projectNames: ReadonlyMap<string, string> }) {
  const who = [entry.accountName, entry.deviceName].filter((x): x is string => x !== null && x !== "").join(" · ");
  const detail = detailOf(entry, projectNames);
  return (
    <div data-testid="remote-audit-row" data-kind={entry.kind} className="flex gap-2 py-1 text-xs text-text-muted">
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
}

/**
 * Settings → Remote access → Accounts (remote-access spec, "Accounts, devices, grants and
 * revocation"): each account with its name, email, verification, "owner" or "another person", a
 * person's granted projects (editable), and its devices (name, paired date, last seen, address,
 * online), each revocable after a confirmation; below, the access log (`ListRemoteAudit`: pairings,
 * refusals, grants, connections, revocations, sign-outs, resets and the attributed actions). Host
 * only: the RPCs answer this Mac's own window, never a remote one.
 */
export function RemoteAccounts() {
  const [accounts, setAccounts] = useState<readonly RemoteAccountView[] | null>(null);
  const [audit, setAudit] = useState<readonly RemoteAuditEntry[]>([]);
  const workspace = useWorkspace();
  const projects = (workspace?.projects ?? []).map((e) => ({ id: e.project.id, name: e.project.name }));
  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteAccounts({}), (next) =>
          Effect.gen(function* () {
            setAccounts(next);
            // The log is read again on every change the view shows (a pairing, a revoke, a connection).
            const entries = yield* client.ListRemoteAudit({ limit: AUDIT_SHOWN }).pipe(Effect.orElseSucceed(() => []));
            setAudit(entries);
          }),
        ).pipe(Effect.ignore),
      ),
    [],
  );
  if (accounts === null) return null;
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));
  return (
    <div data-testid="remote-accounts" className="flex flex-col">
      <div className="px-4 pt-2.5 text-[13px] text-text">{ACCOUNTS_COPY.accounts}</div>
      {accounts.length === 0 ? (
        <div className="px-4 py-2 text-xs text-text-muted">{ACCOUNTS_COPY.noAccounts}</div>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {accounts.map((a) => (
            <AccountBlock key={a.accountId} account={a} projects={projects} />
          ))}
        </div>
      )}
      <div data-testid="remote-audit" className="flex flex-col border-t border-border px-4 py-2.5">
        <span className="text-[13px] text-text">{ACCOUNTS_COPY.auditTitle}</span>
        {audit.length === 0 ? <span className="text-xs text-text-muted">{ACCOUNTS_COPY.auditEmpty}</span> : null}
        {audit.map((e, i) => (
          <AuditRow key={`${e.at}-${e.kind}-${i}`} entry={e} projectNames={projectNames} />
        ))}
      </div>
    </div>
  );
}
