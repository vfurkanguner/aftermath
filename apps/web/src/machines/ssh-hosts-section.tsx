import { type SshHost, sshHostLabel, type SshHostList, SSH_HOSTS_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "@/settings/row-note";
import { hashedNote, sshAction, sshCallFailureText, sshFailureText, sshStateTone } from "./ssh-host-words";

/*
 * AFT-525: the SSH hosts this Mac already knows (its ~/.ssh/config, and recently used hosts from
 * known_hosts), under Machines. Connect runs the owner's own ssh; once connected the host is also an
 * ordinary machine in the list above (an own server reached through the SSH tunnel).
 */

export function SshHostsSection() {
  const [list, setList] = useState<SshHostList | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);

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
            {error ? (
              <span data-testid="ssh-host-error" className="text-danger">
                {error}
              </span>
            ) : null}
          </span>
        }
        trailing={
          action === null ? null : (
            <Button data-testid="ssh-host-connect" variant="ghost" size="row" className="font-normal text-text-muted" disabled={busy === h.alias} onClick={() => connect(h)}>
              {action === "connect" ? SSH_HOSTS_COPY.connect : SSH_HOSTS_COPY.retry}
            </Button>
          )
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
    </div>
  );
}
