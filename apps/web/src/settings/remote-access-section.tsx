import { ACCOUNTS_COPY, type LocalNetworkState, PAIRING_COPY, pairingCopy, REMOTE_COPY, REMOTE_REACHES, type RemoteHostState, type RemoteReach, TAILNET_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { call, onConnected } from "@/data/connection";
import { cn } from "@/lib/utils";
import { reopenPairingPrompt } from "./pairing-prompt";
import { PhonePairingQr } from "./phone-pairing-qr";
import { IphoneNotifications } from "./iphone-notifications";
import { RemoteAccounts } from "./remote-accounts";
import { RowNote } from "./row-note";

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

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const COUNTDOWN_TICK_MS = 1000;
/** `m:ss` left until `closesAt`. */
const timeLeft = (closesAt: number, now: number): string => {
  const s = Math.max(0, Math.ceil((closesAt - now) / MS_PER_SECOND));
  return `${Math.floor(s / SECONDS_PER_MINUTE)}:${String(s % SECONDS_PER_MINUTE).padStart(2, "0")}`;
};

/** The pairing window (host): `Pair a device` while closed; the time left and Stop while open. */
function PairingWindowRow({ host }: { readonly host: RemoteHostState }) {
  const [now, setNow] = useState(() => Date.now());
  // The account hint only when this build signs in with an Aftermath account (spec 2026-12-11).
  const [accountSignIn, setAccountSignIn] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetSignInOptions({})).then((r) => live && r.ok && setAccountSignIn(r.value.account));
    return () => {
      live = false;
    };
  }, []);
  const open = host.pairing !== null;
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [open]);
  // iPhone spec §5.1: a window opened by "Pair a phone" shows its QR code below the row.
  const phoneUrl = host.pairing?.phoneUrl;
  return (
    <>
      <SettingRow
        label={PAIRING_COPY.pairADevice}
        hint={accountSignIn ? PAIRING_COPY.accountSameAccount : undefined}
        aside={
          host.pairing === null ? (
            <>
              <Button data-testid="remote-pair-phone" variant="secondary" size="sm" onClick={() => void call((c) => c.OpenPairingWindow({ phone: true }))}>
                <Icon name="phone" size="sm" />
                {PAIRING_COPY.pairAPhone}
              </Button>
              <Button data-testid="remote-pair-open" variant="default" size="sm" onClick={() => void call((c) => c.OpenPairingWindow({}))}>
                <Icon name="computer" size="sm" />
                {PAIRING_COPY.pairADevice}
              </Button>
            </>
          ) : (
            <>
              {host.pairing.connecting ? (
                <StatusBadge data-testid="remote-pairing-connecting" tone="running" dot>
                  {PAIRING_COPY.connectingDevice}
                </StatusBadge>
              ) : null}
              {host.pairing.pending !== null ? (
                <Button data-testid="remote-pairing-review" variant="default" size="sm" onClick={reopenPairingPrompt}>
                  {PAIRING_COPY.review}
                </Button>
              ) : null}
              <span data-testid="remote-pairing-window" className="text-ui-sm text-text-muted tabular-nums">
                {pairingCopy(phoneUrl === undefined ? PAIRING_COPY.windowOpen : PAIRING_COPY.phoneWaiting, { time: timeLeft(host.pairing.closesAt, now) })}
              </span>
              <Button data-testid="remote-pair-close" variant="secondary" size="sm" onClick={() => void call((c) => c.ClosePairingWindow({}))}>
                {PAIRING_COPY.stopPairing}
              </Button>
            </>
          )
        }
      />
      {phoneUrl === undefined ? null : (
        <div className="px-4 py-3">
          <PhonePairingQr url={phoneUrl} />
        </div>
      )}
    </>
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

/** One path this Mac answers on, as a chip: the lock says whether the network encrypts it. */
function PathChip({ testId, encrypted, children }: { readonly testId: string; readonly encrypted: boolean; readonly children: string }) {
  return (
    <StatusBadge data-testid={testId} tone={encrypted ? "success" : "neutral"}>
      <Icon name={encrypted ? "lock" : "unlock"} size="sm" />
      {children}
    </StatusBadge>
  );
}

/**
 * "Reachable on" (Tailscale spec): the paths this Mac answers on now. LAN unless `tailscale-only`;
 * Tailscale (with its address) when a tailnet is up and the reach allows it, else why not.
 */
function ReachableOnRow({ host }: { readonly host: RemoteHostState }) {
  const lan = host.reach !== "tailscale-only";
  const tailscaleAllowed = host.reach !== "lan-only";
  const address = host.tailnet?.dnsName ?? host.tailnet?.addresses[0] ?? null;
  return (
    <SettingRow
      label={TAILNET_COPY.reachableOn}
      hint={
        tailscaleAllowed && host.tailnet !== null && address !== null ? (
          <span data-testid="remote-tailnet-address" className="tabular-nums">
            {address}
          </span>
        ) : tailscaleAllowed && host.tailnet === null ? (
          <span data-testid="remote-no-tailnet">{TAILNET_COPY.noTailnet}</span>
        ) : undefined
      }
      aside={
        <span data-testid="remote-reachable-on" className="flex flex-wrap items-center justify-end gap-1.5">
          {lan ? (
            <PathChip testId="remote-path-lan" encrypted={false}>
              {TAILNET_COPY.lanChip}
            </PathChip>
          ) : null}
          {tailscaleAllowed && host.tailnet !== null ? (
            <PathChip testId="remote-path-tailnet" encrypted>
              {TAILNET_COPY.chip}
            </PathChip>
          ) : null}
        </span>
      }
    />
  );
}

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

/** Advanced (Tailscale spec): where this Mac is reachable, and the silent same-user check. Folded by default. */
function AdvancedRows({ host }: { readonly host: RemoteHostState }) {
  const [open, setOpen] = useState(false);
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
      <button
        type="button"
        data-testid="remote-advanced-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left text-ui-base text-text outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="chevronRight" size="sm" className={cn("text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90")} />
        {open ? "Hide the network options" : "Show the network options"}
      </button>
      {open ? (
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
      ) : null}
    </>
  );
}

/**
 * Settings → Remote access (host side): On/Off, this Mac's name and its LAN port. On needs this
 * Mac's owner signed in (Settings → Sign-in); a sign-out turns it off on the server, and this row
 * follows `WatchRemoteHost`.
 */
export function RemoteAccessSection() {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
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

  const on = host?.on === true;
  return (
    <div data-testid="settings-remote" className="flex flex-col gap-6">
      <Section title={REMOTE_COPY.sectionTitle} description={REMOTE_COPY.sectionNote}>
        <SettingRow label={REMOTE_COPY.switchLabel} hint={on ? "On: this Mac answers paired devices." : "Off: nothing can connect to this Mac."}>
          <Switch
            data-testid="remote-access-switch"
            data-checked={on ? "true" : "false"}
            checked={on}
            disabled={busy || host === null || (!signedIn && !on)}
            onCheckedChange={toggle}
          />
        </SettingRow>
        {!signedIn ? <RowNote data-testid="remote-access-note">{REMOTE_COPY.signInFirst}</RowNote> : null}
        {failed !== null ? (
          <RowNote data-testid="remote-access-failed" tone="danger">
            {failed}
          </RowNote>
        ) : null}
        {host?.problem != null ? (
          <RowNote data-testid="remote-access-problem" data-problem={host.problem} tone="danger">
            {problemCopy(host)}
          </RowNote>
        ) : null}
        {host?.notice != null ? (
          <SettingRow
            label={
              <span data-testid="remote-access-notice" data-notice={host.notice} className="text-status-danger">
                {REMOTE_COPY.identityReset}
              </span>
            }
            aside={
              <Button data-testid="remote-access-notice-dismiss" variant="secondary" size="sm" onClick={() => void call((c) => c.DismissRemoteNotice({}))}>
                {REMOTE_COPY.dismiss}
              </Button>
            }
          />
        ) : null}
        {host !== null ? <ReachableOnRow host={host} /> : null}
        <LocalNetworkRow />
        <SettingRow
          label={REMOTE_COPY.hostNameLabel}
          aside={
            <span data-testid="remote-host-name" className="truncate text-ui-sm text-text-muted">
              {host?.hostName ?? ""}
            </span>
          }
        />
        <SettingRow
          label={REMOTE_COPY.portLabel}
          aside={
            <span data-testid="remote-port" className="font-mono text-ui-sm text-text-muted tabular-nums">
              {host?.port === null || host === null ? REMOTE_COPY.noPortYet : String(host.port)}
            </span>
          }
        />
      </Section>
      {on && host !== null ? (
        <Section title="Pairing">
          <PairingWindowRow host={host} />
        </Section>
      ) : null}
      <RemoteAccounts />
      <IphoneNotifications />
      {host !== null ? (
        <Section title={TAILNET_COPY.advanced}>
          <AdvancedRows host={host} />
        </Section>
      ) : null}
      {host?.hostId != null ? (
        <Section title="Danger zone">
          <ResetIdentityRow />
        </Section>
      ) : null}
    </div>
  );
}
