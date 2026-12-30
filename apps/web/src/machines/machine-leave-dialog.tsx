import { type Machine, MACHINES_COPY } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { cloudFailureText } from "./machine-words";

/** Forget a machine or remove it from the account (it keeps everything), put a cloud host to sleep, or remove one (nothing is kept). */
export interface LeavingMachine {
  readonly machine: Machine;
  readonly how: "forget" | "remove" | "sleep-cloud" | "remove-cloud";
}

/** Asked before a machine goes: what stays, what is lost, and why it failed if it did. */
export function MachineLeaveDialog({ leaving, onClose }: { readonly leaving: LeavingMachine | null; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [leaving]);
  const name = leaving?.machine.name ?? "";
  const cloud = leaving?.how === "remove-cloud";
  const copy = { forget: MACHINES_COPY.forgetDialog, remove: MACHINES_COPY.removeDialog, "sleep-cloud": MACHINES_COPY.sleepCloudDialog, "remove-cloud": MACHINES_COPY.removeCloudDialog }[leaving?.how ?? "forget"];
  const named = (text: string) => text.replaceAll("{name}", name);
  const go = () => {
    if (leaving === null) return;
    const { id } = leaving.machine;
    setBusy(true);
    setError(null);
    const work = {
      forget: () => call((c) => c.ForgetHost({ hostId: id })),
      remove: () => call((c) => c.RemoveMachine({ machineId: id })),
      "sleep-cloud": () => call((c) => c.SleepCloudHost({ machineId: id })),
      "remove-cloud": () => call((c) => c.RemoveCloudHost({ machineId: id })),
    }[leaving.how];
    void work().then((r) => {
      setBusy(false);
      if (!r.ok) {
        return setError("failed" in copy ? named(copy.failed) : (cloud ? MACHINES_COPY.removeCloudFailed : MACHINES_COPY.sleepCloudFailed).replace("{message}", cloudFailureText(r.error)));
      }
      pushNoticeToast(named(copy.done), "done");
      onClose();
    });
  };
  return (
    <Dialog open={leaving !== null} onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent data-testid="machine-leave-dialog" data-how={leaving?.how} showCloseButton={false} className="sm:max-w-110">
        <DialogHeader>
          <DialogTitle>{named(copy.title)}</DialogTitle>
          <DialogDescription>{named(copy.body)}</DialogDescription>
        </DialogHeader>
        {cloud ? (
          <p data-testid="machine-leave-warning" className="flex items-center gap-2.5 rounded-lg bg-surface px-3.5 py-3 text-ui-base text-text">
            <Icon name="warning" size="sm" className="shrink-0 text-status-warning" />
            {MACHINES_COPY.removeCloudDialog.push}
          </p>
        ) : null}
        {error === null ? null : (
          <p data-testid="machine-leave-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="quiet" size="sm" data-testid="machine-leave-cancel" disabled={busy} onClick={onClose}>
            {MACHINES_COPY.cancel}
          </Button>
          <Button type="button" variant={leaving?.how === "sleep-cloud" ? "default" : "destructive"} size="sm" data-testid="machine-leave-confirm" disabled={busy} onClick={go}>
            {busy ? copy.busy : named(copy.action)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
