import { ACCOUNTS_COPY, PAIRING_COPY, pairingCopy, REMOTE_COPY, REMOTE_REACHES, type RemoteHostState, type RemoteReach, TAILNET_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { call, onConnected } from "@/data/connection";
import { reopenPairingPrompt } from "./pairing-prompt";
import { PhonePairingQr } from "./phone-pairing-qr";
import { ActionButton, Row, Section, Switch } from "./controls";
import { IphoneNotifications } from "./iphone-notifications";
import { RemoteAccounts } from "./remote-accounts";

/**
 * "Reset identity" (Task 10), after a confirmation: the host keeps its id, replaces its key and ends
 * every pairing (Task 4/8's reset path); every paired Mac must pair again.
 */
function ResetIdentityRow() {
  const [asking, setAsking] = useState(false);
  return (
    <Row label={ACCOUNTS_COPY.resetIdentity} hint={ACCOUNTS_COPY.resetIdentityHint}>
      {asking ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-danger">{ACCOUNTS_COPY.resetIdentityConfirm}</span>
          <ActionButton
            testId="remote-reset-identity-confirm"
            danger
            onClick={() => {
              setAsking(false);
              void call((c) => c.ResetIdentity({}));
            }}
          >
            {ACCOUNTS_COPY.confirm}
          </ActionButton>
          <ActionButton testId="remote-reset-identity-cancel" onClick={() => setAsking(false)}>
            {ACCOUNTS_COPY.cancel}
          </ActionButton>
        </div>
      ) : (
        <ActionButton testId="remote-reset-identity" danger onClick={() => setAsking(true)}>
          {ACCOUNTS_COPY.resetIdentity}
        </ActionButton>
      )}
    </Row>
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
      <Row label={PAIRING_COPY.pairADevice} hint={PAIRING_COPY.googleSameClient}>
        {host.pairing === null ? (
          <div className="flex items-center gap-2">
            <ActionButton testId="remote-pair-phone" onClick={() => void call((c) => c.OpenPairingWindow({ phone: true }))}>
              {PAIRING_COPY.pairAPhone}
            </ActionButton>
            <ActionButton testId="remote-pair-open" onClick={() => void call((c) => c.OpenPairingWindow({}))}>
              {PAIRING_COPY.pairADevice}
            </ActionButton>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            {host.pairing.connecting ? (
              <span data-testid="remote-pairing-connecting" className="text-xs text-text">
                {PAIRING_COPY.connectingDevice}
              </span>
            ) : null}
            {host.pairing.pending !== null ? (
              <ActionButton testId="remote-pairing-review" onClick={reopenPairingPrompt}>
                {PAIRING_COPY.review}
              </ActionButton>
            ) : null}
            <span data-testid="remote-pairing-window" className="text-xs text-text-muted tabular-nums">
              {pairingCopy(phoneUrl === undefined ? PAIRING_COPY.windowOpen : PAIRING_COPY.phoneWaiting, { time: timeLeft(host.pairing.closesAt, now) })}
            </span>
            <ActionButton testId="remote-pair-close" onClick={() => void call((c) => c.ClosePairingWindow({}))}>
              {PAIRING_COPY.stopPairing}
            </ActionButton>
          </div>
        )}
      </Row>
      {phoneUrl === undefined ? null : <PhonePairingQr url={phoneUrl} />}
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

/** One path this Mac answers on, as a chip: the dot says whether the network encrypts it. */
function PathChip({ testId, encrypted, children }: { readonly testId: string; readonly encrypted: boolean; readonly children: string }) {
  return (
    <span data-testid={testId} className="flex items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
      <span aria-hidden className={cn("size-1.5 rounded-full", encrypted ? "bg-ok" : "bg-text-muted/40")} />
      {children}
    </span>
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
    <Row label={TAILNET_COPY.reachableOn}>
      <div data-testid="remote-reachable-on" className="flex flex-wrap items-center justify-end gap-1.5">
        {lan ? (
          <PathChip testId="remote-path-lan" encrypted={false}>
            {TAILNET_COPY.lanChip}
          </PathChip>
        ) : null}
        {tailscaleAllowed && host.tailnet !== null ? (
          <>
            <PathChip testId="remote-path-tailnet" encrypted>
              {TAILNET_COPY.chip}
            </PathChip>
            {address === null ? null : (
              <span data-testid="remote-tailnet-address" className="text-xs text-text-muted tabular-nums">
                {address}
              </span>
            )}
          </>
        ) : null}
        {tailscaleAllowed && host.tailnet === null ? (
          <span data-testid="remote-no-tailnet" className="text-xs text-text-muted">
            {TAILNET_COPY.noTailnet}
          </span>
        ) : null}
      </div>
    </Row>
  );
}

/** Advanced (Tailscale spec): where this Mac is reachable, and the silent same-user check. Folded by default. */
function AdvancedRows({ host }: { readonly host: RemoteHostState }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const save = (reach: RemoteReach, sameUserCheck: boolean) => {
    setBusy(true);
    setFailed(false);
    void call((c) => c.SetRemoteReach({ reach, sameUserCheck }))
      .then((r) => setFailed(!r.ok))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <div className="px-4 py-2">
        <button
          type="button"
          data-testid="remote-advanced-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="text-xs text-text-muted outline-none hover:text-text focus-visible:underline"
        >
          {open ? "▾" : "▸"} {TAILNET_COPY.advanced}
        </button>
      </div>
      {open ? (
        <>
          <Row label={TAILNET_COPY.reachLabel} hint={host.reachFixed ? TAILNET_COPY.reachFixed : undefined}>
            <div role="radiogroup" aria-label={TAILNET_COPY.reachLabel} data-testid="remote-reach" data-reach={host.reach} className="flex shrink-0 rounded-md bg-control p-0.5 shadow-control">
              {REMOTE_REACHES.map((reach) => (
                <button
                  key={reach}
                  type="button"
                  role="radio"
                  aria-checked={host.reach === reach}
                  data-testid={`remote-reach-${reach}`}
                  disabled={busy || host.reachFixed}
                  onClick={() => (host.reach === reach ? undefined : save(reach, host.sameUserCheck))}
                  className={cn(
                    "h-6 rounded px-2 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-60",
                    host.reach === reach ? "bg-surface text-text shadow-control" : "text-text-muted hover:text-text",
                  )}
                >
                  {TAILNET_COPY.reaches[reach]}
                </button>
              ))}
            </div>
          </Row>
          <Row label={TAILNET_COPY.sameUserLabel} hint={TAILNET_COPY.sameUserNote}>
            <Switch
              testId="remote-same-user-switch"
              label={TAILNET_COPY.sameUserLabel}
              checked={host.sameUserCheck}
              disabled={busy}
              onChange={(next) => save(host.reach, next)}
            />
          </Row>
          {failed ? (
            <div className="px-4 pb-2">
              <span data-testid="remote-reach-failed" className="text-xs text-danger">
                {TAILNET_COPY.reachFailed}
              </span>
            </div>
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
    <Section testId="settings-remote" title={REMOTE_COPY.sectionTitle} note={REMOTE_COPY.sectionNote}>
      <Row label={REMOTE_COPY.switchLabel}>
        <Switch
          testId="remote-access-switch"
          label={REMOTE_COPY.switchLabel}
          checked={on}
          disabled={busy || host === null || (!signedIn && !on)}
          onChange={toggle}
        />
      </Row>
      {!signedIn ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-note" className="text-xs text-text-muted">
            {REMOTE_COPY.signInFirst}
          </span>
        </div>
      ) : null}
      {failed !== null ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-failed" className="text-xs text-danger">
            {failed}
          </span>
        </div>
      ) : null}
      {host?.problem != null ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-problem" data-problem={host.problem} className="text-xs text-danger">
            {problemCopy(host)}
          </span>
        </div>
      ) : null}
      {host?.notice != null ? (
        <div className="flex items-center justify-between gap-2 px-4 pb-2">
          <span data-testid="remote-access-notice" data-notice={host.notice} className="text-xs text-danger">
            {REMOTE_COPY.identityReset}
          </span>
          <ActionButton testId="remote-access-notice-dismiss" onClick={() => void call((c) => c.DismissRemoteNotice({}))}>
            {REMOTE_COPY.dismiss}
          </ActionButton>
        </div>
      ) : null}
      {on && host !== null ? <PairingWindowRow host={host} /> : null}
      <Row label={REMOTE_COPY.hostNameLabel}>
        <span data-testid="remote-host-name" className="truncate text-xs text-text-muted">
          {host?.hostName ?? ""}
        </span>
      </Row>
      <Row label={REMOTE_COPY.portLabel}>
        <span data-testid="remote-port" className="text-xs text-text-muted tabular-nums">
          {host?.port === null || host === null ? REMOTE_COPY.noPortYet : String(host.port)}
        </span>
      </Row>
      {host !== null ? <ReachableOnRow host={host} /> : null}
      {host?.hostId != null ? <ResetIdentityRow /> : null}
      {host !== null ? <AdvancedRows host={host} /> : null}
      <IphoneNotifications />
      <RemoteAccounts />
    </Section>
  );
}
