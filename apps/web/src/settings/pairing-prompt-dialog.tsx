import { PAIRING_COPY, pairingCopy, type PairingRequest } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { CheckBox } from "@/components/ui/check-box";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { MachineTile } from "@/machines/machine-card";
import { CodeDigits } from "@/remote/code-digits";

/** Who asks, under the device's name: their account, and whether an Aftermath account vouches for it. */
const whoCopy = (request: PairingRequest): string => {
  const who = request.account.email ?? request.account.name;
  if (request.verification === "account") return who;
  // Only the owner's own phone can hold this Mac's one-time code.
  if (request.verification === "qr") return `${who} · ${PAIRING_COPY.yourPhone}`;
  return `${who} · ${PAIRING_COPY.notVerified}`;
};

export interface PairingPromptDialogProps {
  readonly pending: PairingRequest;
  readonly onDismiss: (requestId: string) => void;
}

export function PairingPromptDialog({ pending, onDismiss }: PairingPromptDialogProps) {
  const [grants, setGrants] = useState<ReadonlySet<string>>(new Set());
  const [sameAs, setSameAs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const workspace = useWorkspace();

  const requestId = pending.requestId;
  useEffect(() => {
    setGrants(new Set());
    setSameAs(null);
  }, [requestId]);

  const person = pending.kind === "person";
  const matched = pending.matchedAccountId === null ? undefined : pending.accounts.find((a) => a.accountId === pending.matchedAccountId);
  const choosing = person && matched === undefined && pending.accounts.length > 0;
  const target = matched ?? (sameAs === null ? undefined : pending.accounts.find((a) => a.accountId === sameAs));
  const already = new Set(target?.grants ?? []);
  const decide = (decision: "approve" | "deny", said?: string) => {
    setBusy(true);
    setFailed(false);
    const added = [...grants].filter((id) => !already.has(id));
    void call((c) =>
      c.DecidePairing({ requestId: pending.requestId, decision, grants: added, ...(choosing && sameAs !== null ? { sameAs } : {}) }),
    )
      .then((r) => {
        if (!r.ok) setFailed(true);
        else if (said !== undefined) pushNoticeToast(said, "alert");
      })
      .finally(() => setBusy(false));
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
      <DialogContent data-testid="pairing-prompt" data-kind={pending.kind} data-verification={pending.verification} showCloseButton={false} className="gap-0 sm:max-w-115">
        <DialogHeader className="flex-row items-center gap-3.5 text-left">
          <MachineTile icon={pending.deviceKind === "phone" ? "phone" : "computer"} size="lg" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle data-testid="pairing-prompt-device">{pairingCopy(PAIRING_COPY.promptTitle, { deviceName: pending.deviceName })}</DialogTitle>
            <DialogDescription data-testid="pairing-prompt-who" title={pending.account.name}>
              {whoCopy(pending)}
            </DialogDescription>
          </span>
        </DialogHeader>
        {pending.previouslyRevoked ? (
          <p data-testid="pairing-prompt-revoked" className="mt-3 text-ui-sm text-status-danger">
            {PAIRING_COPY.previouslyRevoked}
          </p>
        ) : null}
        <p className="mt-5 text-ui-sm text-text-muted">{PAIRING_COPY.promptCode}</p>
        <div className="mt-2.5">
          <CodeDigits data-testid="pairing-prompt-code" code={pending.code} />
        </div>
        {choosing ? (
          <fieldset data-testid="pairing-prompt-account-choice" className="mt-5 flex flex-col gap-1.5">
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
          <fieldset data-testid="pairing-prompt-projects" className="mt-5.5">
            <legend className="mb-2 text-ui-sm text-text-muted">{PAIRING_COPY.promptProjects}</legend>
            <div className="flex max-h-60 flex-col divide-y divide-sidebar-line overflow-y-auto rounded-card border border-sidebar-line bg-surface">
              {projects.length === 0 ? <span className="px-3.5 py-2.5 text-ui-base text-text-muted">{PAIRING_COPY.promptNoProjects}</span> : null}
              {projects.map((p) => {
                const has = already.has(p.id);
                return (
                  <label key={p.id} className="flex h-10 shrink-0 items-center gap-3 px-3.5 text-ui-base text-text">
                    <CheckBox data-testid="pairing-prompt-project" data-project-id={p.id} checked={has || grants.has(p.id)} disabled={has} onChange={() => toggle(p.id)} />
                    <span className="truncate">{p.name}</span>
                    {has ? <span className="ml-auto text-ui-sm text-text-muted">{PAIRING_COPY.alreadyGranted}</span> : null}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : (
          <p data-testid="pairing-prompt-owner" className="mt-5 text-ui-base text-text-muted">
            {PAIRING_COPY.promptOwner}
          </p>
        )}
        {pending.clientConfirmed ? null : (
          <p data-testid="pairing-prompt-waiting" role="status" className="mt-4 text-ui-sm text-text-muted">
            {pairingCopy(PAIRING_COPY.waitingForDevice, { deviceName: pending.deviceName })}
          </p>
        )}
        {failed ? (
          <p data-testid="pairing-prompt-failed" role="alert" className="mt-4 text-ui-sm text-status-danger">
            {PAIRING_COPY.promptFailed}
          </p>
        ) : null}
        <div className="mt-5.5 flex items-center gap-2">
          <Button type="button" variant="quiet" size="sm" className="-ml-3" data-testid="pairing-prompt-mismatch" disabled={busy} onClick={() => decide("deny", PAIRING_COPY.promptMismatch)}>
            {PAIRING_COPY.codesDontMatch}
          </Button>
          <Button type="button" variant="chip" size="sm" className="ml-auto" data-testid="pairing-prompt-deny" disabled={busy} onClick={() => decide("deny")}>
            {PAIRING_COPY.deny}
          </Button>
          <Button type="button" size="sm" data-testid="pairing-prompt-approve" disabled={busy || !pending.clientConfirmed} onClick={() => decide("approve")}>
            {PAIRING_COPY.approve}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
