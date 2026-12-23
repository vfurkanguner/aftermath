import { type SshHost, sshHostLabel, type SshHostList, SSH_HOSTS_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "@/settings/row-note";
import { hashedNote, sshAction, sshCallFailureText, sshCanRemove, sshFailureText, sshRunsAsText, sshStateTone } from "./ssh-host-words";

/*
 * AFT-525: the SSH hosts this Mac already knows (its ~/.ssh/config, and recently used hosts from
 * known_hosts), under Machines. Connect runs the owner's own ssh; once connected the host is also an
 * ordinary machine in the list above (an own server reached through the SSH tunnel).
 *
 * AFT-647: each row says how the server there runs (a service that restarts on reboot, or until the
 * remote restarts, and why); Remove forgets the host here and stops the server there, or leaves it.
 */

/** AFT-647: Remove an SSH host: stop its server there, or leave it running. Also opened by Machines' Forget. */
export function RemoveSshHostDialog({ alias, onClose }: { readonly alias: string | null; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setError(""), [alias]);
  const remove = (stopServer: boolean) => {
    if (alias === null) return;
    setBusy(true);
    void call((c) => c.RemoveSshHost({ alias, stopServer })).then((r) => {
      setBusy(false);
      if (!r.ok) setError(sshCallFailureText(alias, r.error));
      else if (stopServer && !r.value.stopped) setError(`Removed here, but the server there could not be stopped${r.value.detail === "" ? "" : ` (${r.value.detail})`}.`);
      else onClose();
    });
  };
  return (
    <Dialog open={alias !== null} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent data-testid="ssh-host-remove-dialog" showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{SSH_HOSTS_COPY.removeTitle.replace("{alias}", alias ?? "")}</DialogTitle>
          <DialogDescription>{SSH_HOSTS_COPY.removeNote}</DialogDescription>
        </DialogHeader>
        {error === "" ? null : (
          <p data-testid="ssh-host-remove-error" className="text-sm text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="ssh-host-remove-cancel" onClick={onClose}>
            {SSH_HOSTS_COPY.removeCancel}
          </Button>
          <Button type="button" variant="secondary" data-testid="ssh-host-remove-keep" disabled={busy} onClick={() => remove(false)}>
            {SSH_HOSTS_COPY.removeKeep}
          </Button>
          <Button type="button" variant="danger" data-testid="ssh-host-remove-stop" disabled={busy} onClick={() => remove(true)}>
            {SSH_HOSTS_COPY.removeStop}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SshHostsSection() {
  const [list, setList] = useState<SshHostList | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchSshHosts({}), (l) => Effect.sync(() => setList(l))).pipe(Effect.ignore)), []);

  const connect = useCallback((h: SshHost) => {
    setBusy(h.alias);
    setErrors((e) => ({ ...e, [h.alias]: "" }));
    void call((c) => c.ConnectSshHost({ alias: h.alias })).then((r) => {
      setBusy(null);
      // A failure the host's row already shows (its state) is not repeated.
      if (!r.ok && (r.error as { _tag?: string } | undefined)?._tag !== "SshConnectFailed") setErrors((e) => ({ ...e, [h.alias]: sshCallFailureText(h.alias, r.error) }));
    });
  }, []);

  if (list === null) return null;
  const config = list.hosts.filter((h) => h.source === "config");
  const recent = list.hosts.filter((h) => h.source === "known-hosts");
  const hashed = hashedNote(list.hashedKnownHosts);

  const row = (h: SshHost) => {
    const action = sshAction(h);
    const error = h.failure === null ? errors[h.alias] : sshFailureText(h.alias, h.failure);
    return (
      <ListItem
        key={h.alias}
        data-testid="ssh-host-row"
        data-alias={h.alias}
        data-state={h.state}
        data-failure={h.failure?.reason ?? "none"}
        className="min-h-14 gap-3 rounded-none px-4 py-2 *:data-[slot=list-item-text]:gap-1"
        icon={
          <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-hover">
            <Icon name="terminal" size="md" />
          </span>
        }
        title={
          <span className="flex items-center gap-2">
            <span data-testid="ssh-host-label" className="truncate">
              {sshHostLabel(h)}
            </span>
            <StatusBadge data-testid="ssh-host-state" tone={sshStateTone(h)} dot className="rounded-sm">
              {SSH_HOSTS_COPY.states[h.state]}
            </StatusBadge>
          </span>
        }
        meta={
          <span className="flex flex-col gap-0.5">
            {h.proxyJump === null ? null : (
              <span data-testid="ssh-host-jump" className="font-mono text-ui-xs text-text-muted">
                {SSH_HOSTS_COPY.via.replace("{jump}", h.proxyJump)}
              </span>
            )}
            {h.runsAs === null ? null : (
              <span data-testid="ssh-host-runs-as" data-mode={h.runsAs.mode} className="text-ui-xs text-text-muted">
                {sshRunsAsText(h.runsAs)}
              </span>
            )}
            {error ? (
              <span data-testid="ssh-host-error" className="text-danger">
                {error}
              </span>
            ) : null}
          </span>
        }
        trailing={
          <span className="flex items-center gap-1">
            {action === null ? null : (
              <Button data-testid="ssh-host-connect" variant="ghost" size="row" className="font-normal text-text-muted" disabled={busy === h.alias} onClick={() => connect(h)}>
                {action === "connect" ? SSH_HOSTS_COPY.connect : SSH_HOSTS_COPY.retry}
              </Button>
            )}
            {sshCanRemove(h) ? (
              <Button data-testid="ssh-host-remove" variant="ghost" size="row" className="font-normal text-text-muted" onClick={() => setRemoving(h.alias)}>
                {SSH_HOSTS_COPY.remove}
              </Button>
            ) : null}
          </span>
        }
      />
    );
  };

  return (
    <div data-testid="ssh-hosts" className="flex flex-col border-t border-border">
      <div className="flex flex-col gap-1 px-4 pt-3 pb-1">
        <span className="text-sm text-text">{SSH_HOSTS_COPY.title}</span>
        <span className="text-xs text-text-muted">{SSH_HOSTS_COPY.note}</span>
      </div>
      {config.length === 0 ? <RowNote data-testid="ssh-hosts-empty">{SSH_HOSTS_COPY.empty}</RowNote> : config.map(row)}
      {recent.length === 0 ? null : (
        <>
          <span className="px-4 pt-2 text-xs text-text-muted">{SSH_HOSTS_COPY.recent}</span>
          {recent.map(row)}
        </>
      )}
      {hashed === null ? null : <RowNote data-testid="ssh-hosts-hashed">{hashed}</RowNote>}
      {list.problems.map((p) => (
        <RowNote key={p} data-testid="ssh-hosts-problem">
          {p}
        </RowNote>
      ))}
      <RemoveSshHostDialog alias={removing} onClose={() => setRemoving(null)} />
    </div>
  );
}
