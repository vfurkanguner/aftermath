import { ACCOUNTS_COPY, ADD_DEVICE_COPY, type LocalNetworkState, PAIRING_COPY, pairingCopy, REMOTE_COPY, REMOTE_REACHES, type RemoteHostState, type RemoteReach, TAILNET_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Section, SectionGroup } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { AddDeviceDialog } from "@/remote/add-device-dialog";
import { type DevicePath, timeLeft } from "@/remote/add-device-model";
import { call, onConnected } from "@/data/connection";
import { cn } from "@/lib/utils";
import { MachineTile } from "@/machines/machine-card";
import { reopenPairingPrompt } from "./pairing-prompt";
import { IphoneNotifications } from "./iphone-notifications";
import { RemoteAudit, RemoteDevices, useRemoteAccounts } from "./remote-accounts";
import { RowNote } from "./row-note";
import { selectSettingsTab } from "./settings-store";
import { startAuth, useSignIn } from "./sign-in-section";

/*
 * Settings › Remote access (host side). Off: one screen that says what it is for and turns it on
 * (signing in first when nobody is). On: this Mac's switch, the devices and people that may use it,
 * and the connection; what few people need is folded under Advanced.
 */

/**
 * "Reset identity" (Task 10), after a confirmation: the host keeps its id, replaces its key and ends
 * every pairing (Task 4/8's reset path); every paired Mac must pair again.
 */
function ResetIdentityRow() {
  const [asking, setAsking] = useState(false);
  return (
    <SettingRow
      label={ACCOUNTS_COPY.resetIdentity}
      hint={asking ? <span className="text-status-danger">{ACCOUNTS_COPY.resetIdentityConfirm}</span> : ACCOUNTS_COPY.resetIdentityHint}
      aside={
        asking ? (
          <>
            <Button data-testid="remote-reset-identity-cancel" variant="secondary" size="sm" onClick={() => setAsking(false)}>
              {ACCOUNTS_COPY.cancel}
            </Button>
            <Button
              data-testid="remote-reset-identity-confirm"
              variant="danger"
              size="sm"
              onClick={() => {
                setAsking(false);
                void call((c) => c.ResetIdentity({}));
              }}
            >
              {ACCOUNTS_COPY.confirm}
            </Button>
          </>
        ) : (
          <Button data-testid="remote-reset-identity" variant="danger" size="sm" onClick={() => setAsking(true)}>
            {ACCOUNTS_COPY.resetIdentity}
          </Button>
        )
      }
    />
  );
}

const COUNTDOWN_TICK_MS = 1000;

/** An open pairing window: what it waits for, the time left, and Stop. */
function PairingWindowRow({ pairing, onShowCode }: { readonly pairing: NonNullable<RemoteHostState["pairing"]>; readonly onShowCode: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const phone = pairing.phoneUrl !== undefined;
  return (
    <div data-testid="remote-pairing" className="flex min-h-15.5 items-center gap-3.5 px-3.5 py-2.5">
      <MachineTile icon={phone ? "phone" : "monitor"} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-testid="remote-pairing-window" className="text-ui-base font-semibold text-text tabular-nums">
          {pairingCopy(phone ? PAIRING_COPY.phoneWaiting : PAIRING_COPY.windowOpen, { time: timeLeft(pairing.closesAt, now) })}
        </span>
        {pairing.connecting ? (
          <span data-testid="remote-pairing-connecting" className="text-ui-sm text-text-muted">
            {PAIRING_COPY.connectingDevice}
          </span>
        ) : phone ? null : (
          <span className="text-ui-sm text-text-muted">{PAIRING_COPY.windowHow}</span>
        )}
      </span>
      {pairing.pending !== null ? (
        <Button data-testid="remote-pairing-review" size="sm" onClick={reopenPairingPrompt}>
          {PAIRING_COPY.review}
        </Button>
      ) : phone ? (
        <Button data-testid="remote-pair-show-code" variant="secondary" size="sm" onClick={onShowCode}>
          {ADD_DEVICE_COPY.phone.showCode}
        </Button>
      ) : null}
      <Button data-testid="remote-pair-close" variant="quiet" size="sm" onClick={() => void call((c) => c.ClosePairingWindow({}))}>
        {PAIRING_COPY.stopPairing}
      </Button>
    </div>
  );
}

/**
 * On and not discoverable (lost advert, retrying or given up), or Off because On could not advertise;
 * Tailscale: waiting for a tailnet to bind (`tailscale-only`), or the same-user check cannot ask.
 */
const problemCopy = (host: RemoteHostState): string => {
  if (host.problem === "tailnet-missing") return TAILNET_COPY.tailnetMissing;
  if (host.problem === "tailnet-check-failed") return TAILNET_COPY.tailnetCheckFailed;
  if (host.problem === "advert-retrying") return REMOTE_COPY.advertRetrying;
  return host.on ? REMOTE_COPY.advertLost : REMOTE_COPY.advertFailed;
};

/**
 * Local Network (2026-12-11): whether macOS lets Aftermath reach the Macs discovery sees on this
 * network (`WatchLocalNetwork`: a probe that gets "No route to host" from a Mac answering mDNS). When
 * denied, a button opens System Settings › Privacy & Security › Local Network.
 */
function LocalNetworkRow() {
  const [state, setState] = useState<LocalNetworkState>("unknown");
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchLocalNetwork({}), (next) => Effect.sync(() => setState(next)))), []);
  const canOpen = window.aftermathShell?.openLocalNetworkSettings !== undefined;
  return (
    <SettingRow
      label={PAIRING_COPY.localNetworkTitle}
      hint={
        <span data-testid="remote-local-network" data-state={state} className={cn(state === "denied" && "text-status-danger")}>
          {PAIRING_COPY.localNetwork[state]}
        </span>
      }
      aside={
        state === "denied" && canOpen ? (
          <Button
            data-testid="remote-open-local-network"
            variant="secondary"
            size="sm"
            onClick={() => void window.aftermathShell?.openLocalNetworkSettings?.().catch(() => false)}
          >
            {PAIRING_COPY.openLocalNetwork}
          </Button>
        ) : undefined
      }
    />
  );
}

/** How long a reach choice waits for the next one before it is written. */
const REACH_SAVE_DELAY_MS = 400;

/** Where this Mac is reachable, and the silent same-user check (Tailscale spec). */
function AdvancedRows({ host }: { readonly host: RemoteHostState }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /**
   * The reach the owner just chose, shown until the host reports it. The arrow keys choose as they
   * move, so the write waits `REACH_SAVE_DELAY_MS` for the last choice: walking past a reach never
   * switches the host to it, and the segments stay enabled (and focused) meanwhile.
   */
  const [picked, setPicked] = useState<RemoteReach | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => clearTimeout(timer.current ?? undefined), []);
  useEffect(() => {
    if (picked === host.reach) setPicked(null);
  }, [picked, host.reach]);
  const save = (reach: RemoteReach, sameUserCheck: boolean) => {
    setBusy(true);
    setFailed(false);
    void call((c) => c.SetRemoteReach({ reach, sameUserCheck }))
      .then((r) => {
        setFailed(!r.ok);
        // Only this save's choice: a newer one still waiting on its timer stays shown.
        if (!r.ok) setPicked((current) => (current === reach ? null : current));
      })
      .finally(() => setBusy(false));
  };
  const pickReach = (reach: RemoteReach) => {
    clearTimeout(timer.current ?? undefined);
    if (reach === host.reach) {
      setPicked(null);
      return;
    }
    setPicked(reach);
    timer.current = setTimeout(() => save(reach, host.sameUserCheck), REACH_SAVE_DELAY_MS);
  };
  return (
    <>
          <SettingRow label={TAILNET_COPY.reachLabel} hint={host.reachFixed ? TAILNET_COPY.reachFixed : undefined}>
            <SegmentedControl
              data-testid="remote-reach"
              data-reach={host.reach}
              value={picked ?? host.reach}
              onValueChange={(reach) => pickReach(reach as RemoteReach)}
              className="shrink-0"
            >
              {REMOTE_REACHES.map((reach) => (
                <SegmentedControlItem key={reach} value={reach} data-testid={`remote-reach-${reach}`} disabled={host.reachFixed}>
                  {TAILNET_COPY.reaches[reach]}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </SettingRow>
          <SettingRow label={TAILNET_COPY.sameUserLabel} hint={TAILNET_COPY.sameUserNote}>
            <Switch
              data-testid="remote-same-user-switch"
              data-checked={host.sameUserCheck ? "true" : "false"}
              checked={host.sameUserCheck}
              disabled={busy}
              onCheckedChange={(next) => save(host.reach, next)}
            />
          </SettingRow>
          {failed ? (
            <RowNote data-testid="remote-reach-failed" tone="danger">
              {TAILNET_COPY.reachFailed}
            </RowNote>
          ) : null}
    </>
  );
}

/** One way to reach this Mac: used or not, and whether the network encrypts it. */
function PathRow({ testId, name, off, encrypted }: { readonly testId: string; readonly name: string; readonly off: string | null; readonly encrypted: boolean }) {
  return (
    <SettingRow
      label={name}
      aside={
        <span data-testid={testId} data-used={off === null ? "true" : "false"} className="flex items-center gap-2 text-ui-sm text-text-muted">
          {off === null ? <Icon name={encrypted ? "lock" : "unlock"} size="sm" /> : null}
          {off ?? (encrypted ? REMOTE_COPY.encrypted : REMOTE_COPY.notEncrypted)}
        </span>
      }
    />
  );
}

/** Tailscale, the local network, and Advanced, which folds out the address, the port and who may connect. */
function ConnectionSection({ host, children }: { readonly host: RemoteHostState; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const address = host.tailnet?.dnsName ?? host.tailnet?.addresses[0] ?? null;
  return (
    <>
      <Section title={REMOTE_COPY.connection}>
        <PathRow
          testId="remote-path-tailnet"
          name={REMOTE_COPY.tailscale}
          encrypted
          off={host.reach === "lan-only" ? REMOTE_COPY.notUsed : host.tailnet === null ? REMOTE_COPY.noTailscale : null}
        />
        <PathRow testId="remote-path-lan" name={REMOTE_COPY.localNetwork} encrypted={false} off={host.reach === "tailscale-only" ? REMOTE_COPY.notUsed : null} />
        <button
          type="button"
          data-testid="remote-advanced-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full items-center gap-2 px-4 py-2.5 text-left text-ui-base text-text outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          {REMOTE_COPY.advanced}
          <span className="flex-1 text-ui-sm text-text-muted">{REMOTE_COPY.advancedNote}</span>
          <Icon name="chevronRight" size="sm" className={cn("text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90")} />
        </button>
        {open ? (
          <>
            {address === null ? null : (
              <SettingRow
                label={REMOTE_COPY.addressLabel}
                aside={
                  <span data-testid="remote-tailnet-address" className="font-mono text-ui-sm text-text-muted">
                    {address}
                  </span>
                }
              />
            )}
            <SettingRow
              label={REMOTE_COPY.portLabel}
              aside={
                <span data-testid="remote-port" className="font-mono text-ui-sm text-text-muted tabular-nums">
                  {host.port === null ? REMOTE_COPY.noPortYet : String(host.port)}
                </span>
              }
            />
            <AdvancedRows host={host} />
            <LocalNetworkRow />
            {host.hostId === null ? null : <ResetIdentityRow />}
          </>
        ) : null}
      </Section>
      {open ? children : null}
    </>
  );
}

/** Off: what remote access gives, and the one button that turns it on. */
function RemoteOff({ signedIn, busy, children, onTurnOn, onSignIn }: { readonly signedIn: boolean; readonly busy: boolean; readonly children: ReactNode; readonly onTurnOn: () => void; readonly onSignIn: () => void }) {
  return (
    <div data-testid="remote-off" className="flex min-h-120 flex-col items-center justify-center text-center">
      <span aria-hidden="true" className="flex items-center gap-2.5">
        <span className="flex size-11 items-center justify-center rounded-xl border border-sidebar-line bg-surface text-text">
          <Icon name="phone" />
        </span>
        <span className="w-6.5 border-t border-dashed border-(--control-ring)" />
        <span className="flex size-14 items-center justify-center rounded-2xl border border-sidebar-line bg-surface-2 text-text">
          <Icon name="computer" size="lg" />
        </span>
        <span className="w-6.5 border-t border-dashed border-(--control-ring)" />
        <span className="flex size-11 items-center justify-center rounded-xl border border-sidebar-line bg-surface text-text">
          <Icon name="monitor" />
        </span>
      </span>
      <h3 className="mt-6.5 text-ui-lg font-semibold text-text">{REMOTE_COPY.offTitle}</h3>
      <p className="mt-2 max-w-85 text-ui-base text-text-muted">{REMOTE_COPY.offBody}</p>
      {signedIn ? (
        <Button data-testid="remote-access-switch" data-checked="false" className="mt-5" disabled={busy} onClick={onTurnOn}>
          {busy ? REMOTE_COPY.turningOn : REMOTE_COPY.turnOn}
        </Button>
      ) : (
        <SignInToTurnOn onAsked={onSignIn} />
      )}
      <p className="mt-7 flex items-center gap-2 text-ui-sm text-text-muted">
        <Icon name="lock" size="sm" />
        {REMOTE_COPY.offNote}
      </p>
      {children}
    </div>
  );
}

/** Signs in in the browser; the section turns remote access on once that is done (`onAsked`). */
function SignInToTurnOn({ onAsked }: { readonly onAsked: () => void }) {
  const { attempt } = useSignIn();
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const start = () => {
    setFailed(null);
    void call((c) => c.GetSignInOptions({})).then((r) => {
      // Without an account server this Mac signs in with a passkey, which Accounts walks through.
      if (r.ok && !r.value.account) return selectSettingsTab("accounts");
      setAsked(true);
      onAsked();
      return startAuth("account", "sign-in").then(setFailed);
    });
  };
  const pending = asked && attempt === "pending" && failed === null;
  return (
    <>
      <Button data-testid="remote-sign-in" className="mt-5" disabled={pending} onClick={start}>
        {pending ? REMOTE_COPY.finishSignIn : REMOTE_COPY.signInToTurnOn}
      </Button>
      {pending ? (
        <Button variant="quiet" size="sm" className="mt-2" data-testid="remote-sign-in-cancel" onClick={() => void call((c) => c.AuthCancel({}))}>
          {ACCOUNTS_COPY.cancel}
        </Button>
      ) : null}
      {failed !== null || (asked && (attempt === "expired" || attempt === "refused")) ? (
        <p data-testid="remote-sign-in-failed" role="alert" className="mt-3 text-ui-sm text-status-danger">
          {failed ?? REMOTE_COPY.signInFailed}
        </p>
      ) : null}
    </>
  );
}

export function RemoteAccessSection() {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { accounts, audit } = useRemoteAccounts();
  /** UI 14: the Add a device dialog, open on a path (null: closed). */
  const [adding, setAdding] = useState<{ readonly initial: DevicePath | null } | null>(null);
  useEffect(
    () =>
      onConnected((client) =>
        Effect.all(
          [
            Stream.runForEach(client.WatchRemoteHost({}), (next) => Effect.sync(() => setHost(next))),
            Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => setSignedIn(next.signedIn))),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    [],
  );

  const toggle = (on: boolean) => {
    setBusy(true);
    setFailed(null);
    void call((c) => c.SetRemoteAccess({ on }))
      .then((r) => {
        if (r.ok) return;
        const reason = (r.error as { reason?: unknown }).reason;
        // An advert failure shows as the host's own problem below; anything else, by action.
        if (reason === "advert-failed") return;
        setFailed(reason === "pairings-not-ended" ? REMOTE_COPY.pairingsNotEnded : on ? REMOTE_COPY.turnOnFailed : REMOTE_COPY.turnOffFailed);
      })
      .finally(() => setBusy(false));
  };

  // "Sign in to turn on": once the owner is signed in, on it goes (signing in may already have done it).
  const wanted = useRef(false);
  const on = host?.on === true;
  useEffect(() => {
    if (on) wanted.current = false;
    if (!wanted.current || signedIn !== true || on) return;
    wanted.current = false;
    toggle(true);
  });

  if (host === null || signedIn === null) return <div data-testid="settings-remote" aria-busy="true" />;
  const notes = (
    <>
      {failed !== null ? (
        <RowNote data-testid="remote-access-failed" tone="danger">
          {failed}
        </RowNote>
      ) : null}
      {host.problem !== null ? (
        <RowNote data-testid="remote-access-problem" data-problem={host.problem} tone="danger">
          {problemCopy(host)}
        </RowNote>
      ) : null}
      {host.notice !== null ? (
        <div className="flex items-center gap-3 pr-3.5">
          <RowNote data-testid="remote-access-notice" data-notice={host.notice} tone="danger" className="flex-1">
            {REMOTE_COPY.identityReset}
          </RowNote>
          <Button data-testid="remote-access-notice-dismiss" variant="quiet" size="sm" onClick={() => void call((c) => c.DismissRemoteNotice({}))}>
            {REMOTE_COPY.dismiss}
          </Button>
        </div>
      ) : null}
    </>
  );
  return (
    <div data-testid="settings-remote" className="flex flex-col gap-8">
      {host.on ? (
        <>
          <SectionGroup>
            <div className="flex min-h-17 items-center gap-3.5 px-3.5 py-3">
              <MachineTile icon="computer" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span data-testid="remote-host-name" className="truncate text-ui-base font-semibold text-text">
                  {pairingCopy(REMOTE_COPY.reachable, { hostName: host.hostName })}
                </span>
                <span className="text-ui-sm text-text-muted">{REMOTE_COPY.reachableNote}</span>
              </span>
              <Switch data-testid="remote-access-switch" data-checked="true" aria-label={REMOTE_COPY.switchLabel} checked disabled={busy} onCheckedChange={toggle} />
            </div>
            {notes}
          </SectionGroup>
          <Section
            title={ACCOUNTS_COPY.devices}
            actions={
              <>
                {/* The other Mac's "Add another Mac" asks for this one. */}
                {host.pairing === null ? (
                  <Button data-testid="remote-pair-open" variant="quiet" size="compact" onClick={() => void call((c) => c.OpenPairingWindow({}))}>
                    {PAIRING_COPY.pairADevice}
                  </Button>
                ) : null}
                <Button data-testid="remote-add-device" variant="secondary" size="compact" onClick={() => setAdding({ initial: null })}>
                  <Icon name="add" size="sm" />
                  {ADD_DEVICE_COPY.button}
                </Button>
              </>
            }
          >
            {host.pairing === null ? null : <PairingWindowRow pairing={host.pairing} onShowCode={() => setAdding({ initial: "phone" })} />}
            {accounts === null ? <RowNote role="status">{ACCOUNTS_COPY.loading}</RowNote> : <RemoteDevices accounts={accounts} />}
          </Section>
          <ConnectionSection host={host}>
            <IphoneNotifications />
            <Section data-testid="remote-audit" title={ACCOUNTS_COPY.auditTitle}>
              <RemoteAudit audit={audit} />
            </Section>
          </ConnectionSection>
        </>
      ) : (
        <RemoteOff signedIn={signedIn} busy={busy} onTurnOn={() => toggle(true)} onSignIn={() => (wanted.current = true)}>
          <div className="mt-2 max-w-110">{notes}</div>
        </RemoteOff>
      )}
      <AddDeviceDialog open={adding !== null} initial={adding?.initial ?? null} onClose={() => setAdding(null)} />
    </div>
  );
}
