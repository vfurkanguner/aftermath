import { ADD_DEVICE_COPY, PAIRING_COPY, pairingCopy, type PairingRequest } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Stepper } from "@/components/ui/stepper";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { PATH_STEPS, shortFingerprint, stepAt, timeLeft } from "@/remote/add-device-model";
import { formatCode } from "@/remote/pairing-screen";

/** The window event that brings a dismissed prompt back ("Review" in Settings → Remote access). */
const REOPEN_EVENT = "aftermath:pairing-prompt-reopen";
export const reopenPairingPrompt = (): void => {
  window.dispatchEvent(new Event(REOPEN_EVENT));
};

/** iPhone spec §5.2: a phone that scanned this Mac's QR code is the owner's ("Your iPhone"). */
const kindCopy = (request: PairingRequest): string =>
  request.kind === "owner" ? (request.deviceKind === "phone" ? PAIRING_COPY.yourPhone : PAIRING_COPY.youAnotherMac) : PAIRING_COPY.anotherPerson;
const verificationCopy = (request: PairingRequest): string =>
  request.verification === "account" ? PAIRING_COPY.verifiedByAccount : request.verification === "qr" ? PAIRING_COPY.phoneLabel : PAIRING_COPY.notVerified;
const SEP = " · ";

/**
 * The host owner's prompt (remote-access spec, "Pairing protocol", step 7), over whatever view is
 * open. Its first line names `{name} · {verification} · {device} · {class}` ("Ayşe · verified by
 * Google · Ayşe's MacBook Air · Another person"), then the email and the comparison code. For another
 * person:
 * - matched by verified `sub`: that account, its grants shown ticked;
 * - else, when the host knows people, "New account" (chosen) or "Same person as {name}"; the chosen
 *   account's grants show ticked;
 * - the projects to grant: none ticked beyond what the account already has (a pairing only adds).
 * Approve waits for the other Mac's "Codes match" (both sides confirm); Deny works any time. Shown
 * only on this Mac's own window (the RPCs are host-only). Dismissing it (Escape, the overlay) is
 * "later", never a Deny (review M6): the request stays pending, nothing counts toward the three
 * refusals, and Settings → Remote access offers "Review" to bring it back.
 */
export function PairingPrompt() {
  const [pending, setPending] = useState<PairingRequest | null>(null);
  /** UI 14: when the pairing window closes (the prompt's countdown). */
  const [closesAt, setClosesAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [grants, setGrants] = useState<ReadonlySet<string>>(new Set());
  /** "Same person as": the chosen account; null is "New account". */
  const [sameAs, setSameAs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const workspace = useWorkspace();
  useEffect(() => {
    const reopen = () => setDismissed(null);
    window.addEventListener(REOPEN_EVENT, reopen);
    return () => window.removeEventListener(REOPEN_EVENT, reopen);
  }, []);

  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteHost({}), (host) =>
          Effect.sync(() => {
            setPending(host.pairing?.pending ?? null);
            setClosesAt(host.pairing?.closesAt ?? null);
          }),).pipe(
          // A remote window (Task 7) is not the host: this prompt simply stays away.
          Effect.ignore,
        ),
      ),
    [],
  );
  const requestId = pending?.requestId ?? null;
  useEffect(() => {
    if (requestId === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [requestId]);
  useEffect(() => {
    setGrants(new Set());
    setSameAs(null);
  }, [requestId]);

  if (pending === null || dismissed === pending.requestId) return null;
  const person = pending.kind === "person";
  const fingerprint = shortFingerprint(pending.deviceFingerprint);
  const matched = pending.matchedAccountId === null ? undefined : pending.accounts.find((a) => a.accountId === pending.matchedAccountId);
  const choosing = person && matched === undefined && pending.accounts.length > 0;
  const target = matched ?? (sameAs === null ? undefined : pending.accounts.find((a) => a.accountId === sameAs));
  const already = new Set(target?.grants ?? []);
  const decide = (decision: "approve" | "deny") => {
    setBusy(true);
    const added = [...grants].filter((id) => !already.has(id));
    void call((c) =>
      c.DecidePairing({ requestId: pending.requestId, decision, grants: added, ...(choosing && sameAs !== null ? { sameAs } : {}) }),
    ).finally(() => setBusy(false));
  };
  const toggle = (projectId: string) =>
    setGrants((before) => {
      const next = new Set(before);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  const projects = workspace?.projects.map((e) => e.project) ?? [];

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : setDismissed(pending.requestId))}>
      <DialogContent data-testid="pairing-prompt" showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{PAIRING_COPY.promptTitle}</DialogTitle>
          {closesAt === null ? null : (
            <span data-testid="pairing-prompt-countdown" className="text-ui-sm text-text-muted tabular-nums">
              {pairingCopy(ADD_DEVICE_COPY.hostWaiting, { time: timeLeft(closesAt, now) })}
            </span>
          )}
        </DialogHeader>
        <Stepper data-testid="pairing-prompt-steps" steps={PATH_STEPS.host} {...stepAt("host", "confirm")} />
        <div className="flex items-center gap-3 rounded-lg bg-surface-2 p-3">
          <TintedIcon name={pending.deviceKind === "phone" ? "phone" : "computer"} hue={pending.deviceKind === "phone" ? "teal" : "violet"} size="lg" label={ADD_DEVICE_COPY.whoAsking} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <DialogDescription data-testid="pairing-prompt-who" className="text-text">
              <span data-testid="pairing-prompt-name" className="font-medium">
                {pending.account.name}
              </span>
              {SEP}
              <span data-testid="pairing-prompt-verification">{verificationCopy(pending)}</span>
              {SEP}
              <span data-testid="pairing-prompt-device">{pending.deviceName}</span>
              {SEP}
              <span data-testid="pairing-prompt-kind">{kindCopy(pending)}</span>
            </DialogDescription>
            {fingerprint === null ? null : (
              <span data-testid="pairing-prompt-fingerprint" className="font-mono text-ui-sm text-text-muted">
                {pairingCopy(ADD_DEVICE_COPY.fingerprint, { fingerprint })}
              </span>
            )}
          </span>
        </div>
        <div className="flex flex-col gap-1 text-ui-sm">
          {pending.account.email === null ? null : (
            <span data-testid="pairing-prompt-email" className="text-text-muted">
              {pending.account.email}
            </span>
          )}
          {pending.previouslyRevoked ? (
            <span data-testid="pairing-prompt-revoked" className="text-ui-xs text-status-danger">
              {PAIRING_COPY.previouslyRevoked}
            </span>
          ) : null}
        </div>
        <p data-testid="pairing-prompt-code" className="text-center font-mono text-3xl tracking-widest text-text tabular-nums">
          {formatCode(pending.code)}
        </p>
        {choosing ? (
          <fieldset data-testid="pairing-prompt-account-choice" className="flex flex-col gap-1.5">
            <legend className="mb-1 text-ui-xs text-text-muted">{PAIRING_COPY.accountChoice}</legend>
            <label data-testid="pairing-prompt-new-account" className="flex items-center gap-2 text-ui-sm text-text">
              <input type="radio" name="pairing-account" checked={sameAs === null} onChange={() => setSameAs(null)} />
              <span>{PAIRING_COPY.newAccount}</span>
            </label>
            {pending.accounts.map((a) => (
              <label key={a.accountId} data-testid="pairing-prompt-same-as" data-account-id={a.accountId} className="flex items-center gap-2 text-ui-sm text-text">
                <input type="radio" name="pairing-account" checked={sameAs === a.accountId} onChange={() => setSameAs(a.accountId)} />
                <span data-testid="pairing-prompt-same-as-name" className="truncate">
                  {pairingCopy(PAIRING_COPY.sameAs, { name: a.name })}
                </span>
                <span data-testid="pairing-prompt-same-as-verification" className="text-ui-xs text-text-muted">
                  {a.verified ? PAIRING_COPY.verifiedByAccount : PAIRING_COPY.notVerified}
                </span>
              </label>
            ))}
            {pending.verification === "none" && target?.verified === true ? (
              // Review M5: linking a self-asserted name to a Google-verified account is the owner's call.
              <p data-testid="pairing-prompt-link-warning" className="text-ui-xs text-status-danger">
                {pairingCopy(PAIRING_COPY.linkUnverified, { name: pending.account.name })}
              </p>
            ) : null}
          </fieldset>
        ) : null}
        {person ? (
          <fieldset data-testid="pairing-prompt-projects" className="flex flex-col gap-1.5">
            <legend className="mb-1 text-ui-xs text-text-muted">{PAIRING_COPY.promptProjects}</legend>
            {projects.length === 0 ? <span className="text-ui-xs text-text-muted">{PAIRING_COPY.promptNoProjects}</span> : null}
            {projects.map((p) => {
              const has = already.has(p.id);
              return (
                <label key={p.id} className="flex items-center gap-2 text-ui-sm text-text">
                  <input
                    type="checkbox"
                    data-testid="pairing-prompt-project"
                    data-project-id={p.id}
                    checked={has || grants.has(p.id)}
                    disabled={has}
                    onChange={() => toggle(p.id)}
                  />
                  <span className="truncate">{p.name}</span>
                  {has ? <span className="text-ui-xs text-text-muted">{PAIRING_COPY.alreadyGranted}</span> : null}
                </label>
              );
            })}
          </fieldset>
        ) : null}
        {pending.clientConfirmed ? null : (
          <p data-testid="pairing-prompt-waiting" className="text-ui-xs text-text-muted">
            {pairingCopy(PAIRING_COPY.waitingForDevice, { deviceName: pending.deviceName })}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="pairing-prompt-deny" disabled={busy} onClick={() => decide("deny")}>
            {PAIRING_COPY.deny}
          </Button>
          <Button type="button" data-testid="pairing-prompt-approve" disabled={busy || !pending.clientConfirmed} onClick={() => decide("approve")}>
            {PAIRING_COPY.approve}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
