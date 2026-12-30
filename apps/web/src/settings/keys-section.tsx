import type { VaultKey } from "@aftermath/contracts";
import { useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { AddKey, ReplaceKey } from "@/bots/add-key";
import { BotAvatar } from "@/bots/bot-avatar";
import { botName } from "@/bots/bot-words";
import { askBot, useBots } from "@/bots/bots-store";
import { KeyMark } from "@/bots/key-mark";
import { useVaultKeys } from "@/bots/vault-store";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SectionGroup, SectionHeader } from "@/components/ui/section";
import { agoShort } from "@/shell/pull-requests-view";

/** Settings › Keys: the owner's keys to other services, and the bots that use each. */
export function KeysSection() {
  const keys = useVaultKeys();
  const bots = useBots();
  const [open, setOpen] = useState<{ readonly what: "add" } | { readonly what: "replace" | "remove"; readonly key: VaultKey } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();
  const remove = async (key: VaultKey): Promise<void> => {
    setBusy(true);
    const r = await askBot((c) => c.RemoveVaultKey({ keyId: key.id }));
    setBusy(false);
    setOpen(null);
    setError(r.ok ? null : r.why);
  };
  const users = (key: VaultKey) => bots.filter((b) => key.bots.includes(b.id));
  return (
    <section aria-label="Your keys" className="flex flex-col gap-3">
      <SectionHeader
        title="Your keys"
        description="Locked on this Mac. No agent can read them."
        actions={
          <Button type="button" data-testid="keys-add" size="sm" variant="primary" onClick={() => setOpen({ what: "add" })}>
            <Icon name="add" size="sm" aria-hidden="true" />
            Add key
          </Button>
        }
      />
      {keys === null ? null : keys.length === 0 ? (
        <EmptyState icon="key" title="No keys yet" description="A bot uses one to look something up in another service." />
      ) : (
        <SectionGroup>
          {keys.map((k) => (
            <div key={k.id} data-testid="key-row" className="flex min-h-14 items-center gap-3 py-2 pr-2 pl-3">
              <KeyMark host={k.host} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-ui-base font-medium text-text">{k.name}</span>
                <span className="truncate font-mono text-ui-sm text-text-muted">{k.host}</span>
              </span>
              <span className="flex shrink-0 gap-1.5">
                {users(k).map((b) => (
                  <span key={b.id} role="img" aria-label={botName(b)} title={botName(b)}>
                    <BotAvatar look={b.look} className="size-6" />
                  </span>
                ))}
              </span>
              <span className="w-16 shrink-0 text-right text-ui-base text-text-muted">{k.usedAt === null ? "Never" : agoShort(new Date(k.usedAt).toISOString(), now)}</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="quiet" size="icon-compact" aria-label={`More for ${k.name}`} data-testid="key-more">
                    <Icon name="more" size="sm" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem data-testid="key-replace" icon={<Icon name="key" size="sm" />} onSelect={() => setOpen({ what: "replace", key: k })}>
                    Paste a new one
                  </DropdownMenuItem>
                  <DropdownMenuItem data-testid="key-remove" variant="destructive" icon={<Icon name="delete" size="sm" />} onSelect={() => setOpen({ what: "remove", key: k })}>
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ))}
        </SectionGroup>
      )}
      {error === null ? null : (
        <p role="alert" className="m-0 px-1 text-ui-base text-danger-text">
          {error}
        </p>
      )}
      {open?.what === "add" ? <AddKey onClose={() => setOpen(null)} /> : null}
      {open?.what === "replace" ? <ReplaceKey vaultKey={open.key} onClose={() => setOpen(null)} /> : null}
      {open?.what === "remove" ? (
        <ConfirmDialog
          open
          testId="key-remove-ask"
          title={`Remove the ${open.key.name} key?`}
          description={users(open.key).length === 0 ? "No bot uses it. It stays valid at the service until you end it there." : `${users(open.key).map(botName).join(", ")} can no longer use it. It stays valid at the service until you end it there.`}
          confirmLabel="Remove"
          danger
          busy={busy}
          onConfirm={() => void remove(open.key)}
          onCancel={() => setOpen(null)}
        />
      ) : null}
    </section>
  );
}
