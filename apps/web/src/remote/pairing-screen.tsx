import { PAIRING_COPY, pairingCopy, type PairingPhase } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Button } from "@/components/ui/button";
import { Illustration, type IllustrationName } from "@/components/ui/illustration";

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

/**
 * A pairing that ended on this side (2026-12-11): what happened, and for a Mac that could not be
 * reached, what the OS said and what to check (Local Network permission, firewall, same network).
 */
function PairingFailed({ view, name }: { readonly view: Extract<PairingPhase, { phase: "failed" }>; readonly name: string }) {
  const detail = withDetail(view.detail);
  const title = pairingCopy(PAIRING_COPY.failed[view.reason], { hostName: name, detail });
  if (view.reason !== "unreachable") {
    return (
      <p data-testid="pairing-result" data-failure={view.reason} className="text-sm text-danger">
        {title}
      </p>
    );
  }
  const error = view.error ?? "other";
  return (
    <div data-testid="pairing-result" data-failure={view.reason} data-error={error} className="flex flex-col items-center gap-2">
      <p className="text-sm text-danger">{title}</p>
      <p data-testid="pairing-os-error" className="text-xs text-text">
        {pairingCopy(PAIRING_COPY.connectErrors[error], { detail })}
      </p>
      <p data-testid="pairing-unreachable-help" className="text-xs text-text-muted">
        {PAIRING_COPY.unreachableHelp}
      </p>
      {window.aftermathShell?.openLocalNetworkSettings !== undefined ? (
        <Button
          data-testid="pairing-open-local-network"
          variant="secondary"
          size="sm"
          onClick={() => void window.aftermathShell?.openLocalNetworkSettings?.().catch(() => false)}
        >
          {PAIRING_COPY.openLocalNetwork}
        </Button>
      ) : null}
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
}: {
  readonly address: string;
  readonly port: number;
  /** The name discovery showed (undefined for a typed address) until the host says its own. */
  readonly hostName: string | undefined;
  readonly onPaired: () => void;
}) {
  const [view, setView] = useState<View>({ phase: "connecting" });
  const [named, setNamed] = useState<string | undefined>(hostName);
  const opened = useRef<string | null>(null);
  const paired = useRef(onPaired);
  paired.current = onPaired;

  useEffect(() => {
    // One pairing per mount: a reconnect of this window's own server link does not start another.
    let ran = false;
    return onConnected((client) => {
      if (ran) return Effect.sync(() => setView({ phase: "failed", reason: "unexpected", detail: "this window lost its connection to Aftermath" }));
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
      {view.phase === "connecting" ? <p className="text-sm text-text-muted">{PAIRING_COPY.connecting}</p> : null}
      {view.phase === "browser" ? (
        <>
          <p data-testid="pairing-signing-in" className="text-sm text-text">
            {PAIRING_COPY.signingIn}
          </p>
          <Button data-testid="pairing-signing-in-cancel" variant="secondary" size="sm" onClick={() => void call((c) => c.AuthCancel({}))}>
            {PAIRING_COPY.cancel}
          </Button>
        </>
      ) : null}
      {view.phase === "code" ? (
        <>
          <p data-testid="pairing-confirm-on" className="text-sm text-text">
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
          <p data-testid="pairing-waiting" className="text-sm text-text">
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
        <p data-testid="pairing-result" className="text-sm text-text">
          {pairingCopy(PAIRING_COPY.pairedWith, { hostName: name })}
        </p>
      ) : null}
      {view.phase === "refused" ? (
        <p data-testid="pairing-result" data-reason={view.reason} className="text-sm text-danger">
          {pairingCopy(PAIRING_COPY.refused[view.reason], { hostName: view.hostName ?? name })}
        </p>
      ) : null}
      {view.phase === "failed" ? <PairingFailed view={view} name={name} /> : null}
      {view.phase === "error" ? (
        <p data-testid="pairing-result" className="text-sm text-danger">
          {view.message}
        </p>
      ) : null}
    </div>
  );
}
