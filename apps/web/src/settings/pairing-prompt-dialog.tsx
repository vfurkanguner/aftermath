import { ADD_DEVICE_COPY, PAIRING_COPY, pairingCopy, type PairingRequest } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Stepper } from "@/components/ui/stepper";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { PATH_STEPS, stepAt, timeLeft } from "@/remote/add-device-model";
import { formatCode } from "@/remote/pairing-screen";

const kindCopy = (request: PairingRequest): string =>
  request.kind === "owner" ? (request.deviceKind === "phone" ? PAIRING_COPY.yourPhone : PAIRING_COPY.youAnotherMac) : PAIRING_COPY.anotherPerson;
const verificationCopy = (request: PairingRequest): string =>
  request.verification === "account" ? PAIRING_COPY.verifiedByAccount : request.verification === "qr" ? PAIRING_COPY.phoneLabel : PAIRING_COPY.notVerified;
const SEP = " · ";

export interface PairingPromptDialogProps {
  readonly pending: PairingRequest;
  readonly closesAt: number | null;
  readonly onDismiss: (requestId: string) => void;
}

export function PairingPromptDialog({ pending, closesAt, onDismiss }: PairingPromptDialogProps) {
  const [now, setNow] = useState(() => Date.now());
  const [grants, setGrants] = useState<ReadonlySet<string>>(new Set());
  const [sameAs, setSameAs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const workspace = useWorkspace();

  const requestId = pending.requestId;
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [requestId]);
  useEffect(() => {
    setGrants(new Set());
    setSameAs(null);
  }, [requestId]);

  const person = pending.kind === "person";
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
    <Dialog open onOpenChange={(next) => (next ? undefined : onDismiss(pending.requestId))}>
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
