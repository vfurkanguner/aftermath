import { ADD_DEVICE_COPY, type ConnectError, type LocalNetworkState, PAIRING_COPY, pairingCopy, type PairingPhase } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Button } from "@/components/ui/button";
import { Illustration, type IllustrationName } from "@/components/ui/illustration";
import { StatusBadge } from "@/components/ui/status";
import { type CheckId, unreachableChecks } from "./add-device-model";

/** UI 9: pairing two Macs shows the machines; done shows the ticked list; an end that failed, the cut cloud. */
const phaseIllustration = (phase: View["phase"]): IllustrationName =>
  phase === "paired" ? "allDone" : phase === "refused" || phase === "failed" || phase === "error" ? "error" : phase === "browser" ? "signIn" : "machines";

/** The code as shown: two groups of three ("123 456"). */
const CODE_GROUP = 3;
export const formatCode = (code: string): string => `${code.slice(0, CODE_GROUP)} ${code.slice(CODE_GROUP)}`;

type View = PairingPhase | { readonly phase: "error"; readonly message: string };

const errorCopy = (error: unknown): string => {
  const tag = (error as { _tag?: unknown } | null)?._tag;
  if (tag === "NotSignedIn") return PAIRING_COPY.notSignedIn;
  if (tag === "RemoteUnavailable") return PAIRING_COPY.noKeychain;
  return pairingCopy(PAIRING_COPY.failed.unexpected, { detail: "" });
};

/** ": detail" after a sentence, or nothing. */
const withDetail = (detail: string | undefined): string => (detail === undefined || detail === "" ? "" : `: ${detail}`);

/** A check's badge: the likely cause, ruled out, or still to look at. */
const CHECK_TONE = { fail: "danger", ok: "success", check: "neutral" } as const;

/**
 * UI 14: the staged checks after a Mac could not be reached (2026-12-11), most likely cause first:
 * Local Network permission (its live state and a Settings button), remote access on the other Mac,
 * firewall, Wi-Fi isolation, the Tailscale address. Never a generic "not accepting pairings".
 */
function UnreachableChecks({ error, onTypeAddress }: { readonly error: ConnectError; readonly onTypeAddress?: (() => void) | undefined }) {
  const [localNetwork, setLocalNetwork] = useState<LocalNetworkState>("unknown");
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchLocalNetwork({}), (next) => Effect.sync(() => setLocalNetwork(next))).pipe(Effect.ignore)), []);
  const copy = ADD_DEVICE_COPY.checks;
  const canOpen = window.aftermathShell?.openLocalNetworkSettings !== undefined;
  const fixOf = (id: CheckId): string =>
    id === "local-network" ? copy.localNetwork[localNetwork] : id === "remote-on" ? copy.remoteOn.fix : id === "firewall" ? copy.firewall.fix : id === "wifi" ? copy.wifi.fix : copy.tailscale.fix;
  const labelOf = (id: CheckId): string =>
    id === "local-network" ? copy.localNetwork.label : id === "remote-on" ? copy.remoteOn.label : id === "firewall" ? copy.firewall.label : id === "wifi" ? copy.wifi.label : copy.tailscale.label;
  return (
    <div data-testid="pairing-unreachable-help" className="flex w-full flex-col gap-2 text-left">
      <span className="text-ui-sm font-medium text-text">{copy.title}</span>
      <ol className="flex flex-col gap-2">
        {unreachableChecks(error, localNetwork).map((c) => (
          <li key={c.id} data-testid="pairing-check" data-check={c.id} data-status={c.status} className="flex flex-col gap-1 rounded-lg bg-surface-2 px-3 py-2">
            <span className="flex items-center gap-2">
              <StatusBadge tone={CHECK_TONE[c.status]} dot>
                {labelOf(c.id)}
              </StatusBadge>
            </span>
            <span data-testid="pairing-check-fix" className="text-ui-sm text-text-muted">
              {fixOf(c.id)}
            </span>
            {c.id === "local-network" && c.status !== "ok" && canOpen ? (
              <Button
                data-testid="pairing-open-local-network"
                className="self-start"
                variant="secondary"
                size="sm"
                onClick={() => void window.aftermathShell?.openLocalNetworkSettings?.().catch(() => false)}
              >
                {PAIRING_COPY.openLocalNetwork}
              </Button>
            ) : null}
            {c.id === "tailscale" && onTypeAddress !== undefined ? (
              <Button data-testid="pairing-type-address" className="self-start" variant="secondary" size="sm" onClick={onTypeAddress}>
                {copy.typeAddress}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * A pairing that ended on this side (2026-12-11): what happened, and for a Mac that could not be
 * reached, what the OS said and the staged checks with their fixes.
 */
function PairingFailed({ view, name, onTypeAddress }: { readonly view: Extract<PairingPhase, { phase: "failed" }>; readonly name: string; readonly onTypeAddress?: (() => void) | undefined }) {
  const detail = withDetail(view.detail);
  const title = pairingCopy(PAIRING_COPY.failed[view.reason], { hostName: name, detail });
  if (view.reason !== "unreachable") {
    return (
      <p data-testid="pairing-result" data-failure={view.reason} className="text-ui-sm text-status-danger">
        {title}
      </p>
    );
  }
  const error = view.error ?? "other";
  return (
    <div className="flex w-full flex-col items-center gap-3">
      <div data-testid="pairing-result" data-failure={view.reason} data-error={error} className="flex flex-col items-center gap-1">
        <p className="text-ui-base font-medium text-status-danger">{title}</p>
        <p data-testid="pairing-os-error" className="text-ui-sm text-text">
          {pairingCopy(PAIRING_COPY.connectErrors[error], { detail })}
        </p>
      </div>
      <UnreachableChecks error={error} onTypeAddress={onTypeAddress} />
    </div>
  );
}

/** The other Mac is on but its "Pair a device" window is not open: say so, and how to open it. */
function ClosedRefusal({ name }: { readonly name: string }) {
  return (
    <div data-testid="pairing-result" data-reason="closed" className="flex flex-col items-center gap-2">
      <p className="text-ui-base font-medium text-text">{pairingCopy(ADD_DEVICE_COPY.closedTitle, { hostName: name })}</p>
      <p data-testid="pairing-closed-fix" className="max-w-sm text-ui-sm text-text-muted">
        {pairingCopy(ADD_DEVICE_COPY.closedFix, { hostName: name })}
      </p>
    </div>
  );
}

/**
 * The client's pairing with one host (remote-access spec, "Pairing protocol", client screen):
 * connecting, the Google round in the system browser (`Signing in in your browser…`), then the
 * comparison code with `Confirm on {hostName}`, `Codes match` and `Codes don't match`; after
 * `Codes match`, the host owner's Approve is awaited; then paired or refused. Nothing is stored
 * before both this Mac's user and the host's owner confirmed.
 * Unmounting (the dialog closed) ends the pairing on both sides. Each phase is `data-phase`.
 */
export function PairingScreen({
  address,
  port,
  hostName,
  onPaired,
  onPhase,
  onRetry,
  onTypeAddress,
}: {
  readonly address: string;
  readonly port: number;
  /** The name discovery showed (undefined for a typed address) until the host says its own. */
  readonly hostName: string | undefined;
  readonly onPaired: () => void;
  /** UI 14: each phase as it arrives (the Add a device stepper follows it). */
  readonly onPhase?: ((phase: View["phase"]) => void) | undefined;
  /** UI 14: a pairing that ended can start again ("Try again"). */
  readonly onRetry?: (() => void) | undefined;
  /** UI 14: back to the address field (a Tailscale address instead). */
  readonly onTypeAddress?: (() => void) | undefined;
}) {
  const [view, setView] = useState<View>({ phase: "connecting" });
  const [named, setNamed] = useState<string | undefined>(hostName);
  const opened = useRef<string | null>(null);
  const paired = useRef(onPaired);
  paired.current = onPaired;
  const phased = useRef(onPhase);
  phased.current = onPhase;
  useEffect(() => phased.current?.(view.phase), [view.phase]);

  useEffect(() => {
    // One pairing per mount: a reconnect of this window's own server link does not start another.
    let ran = false;
    return onConnected((client) => {
      // Only a pairing still under way was cut off: a finished one (paired, refused, failed) keeps its view.
      if (ran) {
        return Effect.sync(() =>
          setView((prev) =>
            prev.phase === "paired" || prev.phase === "refused" || prev.phase === "failed" || prev.phase === "error"
              ? prev
              : { phase: "failed", reason: "unexpected", detail: "this window lost its connection to Aftermath" },
          ),
        );
      }
      ran = true;
      return Stream.runForEach(client.StartPairing({ address, port }), (next) =>
        Effect.sync(() => {
          setView(next);
          if (next.phase === "code" || next.phase === "confirmed") setNamed(next.hostName);
          if (next.phase === "paired") paired.current();
        }),
      ).pipe(Effect.catch((error) => Effect.sync(() => setView({ phase: "error", message: errorCopy(error) }))));
    });
  }, [address, port]);

  // The Google round opens in the system browser once per URL (the main checks it is ours).
  useEffect(() => {
    if (view.phase !== "browser" || opened.current === view.url) return;
    opened.current = view.url;
    void window.aftermathShell?.openAuthUrl?.(view.url).catch(() => false);
  }, [view]);

  const name = named ?? `${address}:${port}`;
  return (
    <div data-testid="pairing-screen" data-phase={view.phase} className="flex flex-col items-center gap-3 py-4 text-center">
      {/* UI 9: one illustration slot for every phase (same size, so a phase change never shifts). */}
      <Illustration data-testid="pairing-illustration" name={phaseIllustration(view.phase)} size="sm" />
      {view.phase === "connecting" ? <p className="text-ui-sm text-text-muted">{PAIRING_COPY.connecting}</p> : null}
      {view.phase === "browser" ? (
        <>
          <p data-testid="pairing-signing-in" className="text-ui-sm text-text">
            {PAIRING_COPY.signingIn}
          </p>
          <Button data-testid="pairing-signing-in-cancel" variant="secondary" size="sm" onClick={() => void call((c) => c.AuthCancel({}))}>
            {PAIRING_COPY.cancel}
          </Button>
        </>
      ) : null}
      {view.phase === "code" ? (
        <>
          <p data-testid="pairing-confirm-on" className="text-ui-sm text-text">
            {pairingCopy(PAIRING_COPY.confirmOn, { hostName: view.hostName })}
          </p>
          <p data-testid="pairing-code" className="font-mono text-3xl tracking-widest text-text tabular-nums">
            {formatCode(view.code)}
          </p>
          <div className="flex gap-2">
            <Button data-testid="pairing-mismatch" variant="danger" size="sm" onClick={() => void call((c) => c.RejectCode({ pairingId: view.pairingId }))}>
              {PAIRING_COPY.codesDontMatch}
            </Button>
            <Button data-testid="pairing-match" variant="default" size="sm" onClick={() => void call((c) => c.ConfirmCode({ pairingId: view.pairingId }))}>
              {PAIRING_COPY.codesMatch}
            </Button>
          </div>
        </>
      ) : null}
      {view.phase === "confirmed" ? (
        <>
          <p data-testid="pairing-waiting" className="text-ui-sm text-text">
            {pairingCopy(PAIRING_COPY.waitingForHost, { hostName: view.hostName })}
          </p>
          <p data-testid="pairing-code" className="font-mono text-3xl tracking-widest text-text-muted tabular-nums">
            {formatCode(view.code)}
          </p>
          <Button data-testid="pairing-mismatch" variant="danger" size="sm" onClick={() => void call((c) => c.RejectCode({ pairingId: view.pairingId }))}>
            {PAIRING_COPY.codesDontMatch}
          </Button>
        </>
      ) : null}
      {view.phase === "paired" ? (
        <>
          <p data-testid="pairing-result" className="text-ui-md font-medium text-text">
            {pairingCopy(PAIRING_COPY.pairedWith, { hostName: name })}
          </p>
          <p className="text-ui-sm text-text-muted">{ADD_DEVICE_COPY.mac.doneBody}</p>
        </>
      ) : null}
      {view.phase === "refused" && view.reason === "closed" ? <ClosedRefusal name={view.hostName ?? name} /> : null}
      {view.phase === "refused" && view.reason !== "closed" ? (
        <p data-testid="pairing-result" data-reason={view.reason} className="text-ui-sm text-status-danger">
          {pairingCopy(PAIRING_COPY.refused[view.reason], { hostName: view.hostName ?? name })}
        </p>
      ) : null}
      {view.phase === "failed" ? <PairingFailed view={view} name={name} onTypeAddress={onTypeAddress} /> : null}
      {view.phase === "error" ? (
        <p data-testid="pairing-result" className="text-ui-sm text-status-danger">
          {view.message}
        </p>
      ) : null}
      {(view.phase === "failed" || view.phase === "refused" || view.phase === "error") && onRetry !== undefined ? (
        <Button data-testid="pairing-retry" variant="default" size="sm" onClick={onRetry}>
          {ADD_DEVICE_COPY.tryAgain}
        </Button>
      ) : null}
    </div>
  );
}
