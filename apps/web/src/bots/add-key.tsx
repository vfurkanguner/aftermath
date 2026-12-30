import { type Bot, KEY_NAME_MAX, KEY_SECRET_MAX, KEY_SERVICES, keyHostOf, keySecretProblem, keyServiceOf, type VaultKey } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BotAvatar } from "./bot-avatar";
import { askBot, changeBot } from "./bots-store";

function Labelled({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <label className="flex flex-col gap-2 text-ui-base text-text-muted">
      {label}
      {children}
    </label>
  );
}

/** What is typed here is sent once and never comes back. */
export function SecretInput({ value, onChange, onEnter, testId, placeholder, label, autoFocus = false }: { readonly value: string; readonly onChange: (v: string) => void; readonly onEnter: () => void; readonly testId: string; readonly placeholder?: string; readonly label: string; readonly autoFocus?: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <span className="relative flex min-w-0 flex-1">
      <Input
        autoFocus={autoFocus}
        data-testid={testId}
        aria-label={label}
        type={shown ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        maxLength={KEY_SECRET_MAX}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) onEnter();
        }}
        className="pr-10 text-ui-base"
      />
      <Button type="button" variant="quiet" size="icon-compact" aria-label={shown ? "Hide the key" : "Show the key"} className="absolute top-1/2 right-1.5 -translate-y-1/2" onClick={() => setShown(!shown)}>
        <Icon name={shown ? "show" : "hide"} size="sm" />
      </Button>
    </span>
  );
}

/** A key for one address: the bot's, or one to switch on later. */
export function AddKey({ bot, onClose }: { readonly bot?: Bot | undefined; readonly onClose: () => void }) {
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [secret, setSecret] = useState("");
  const [asks, setAsks] = useState(bot?.asks.keys ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to = keyHostOf(host);
  const ready = name.trim() !== "" && to !== null && keySecretProblem(secret.trim()) === null;
  const add = async (): Promise<void> => {
    if (!ready || to === null || busy) return;
    setBusy(true);
    const setAsk = async (b: Bot): Promise<string | null> => changeBot((c) => c.UpdateBot({ botId: b.id, asks: { ...b.asks, keys: asks } }));
    // Asking comes before the key and not asking after it: the key is never on with less than was chosen, nor the others when this one was refused.
    const why = bot === undefined || bot.asks.keys || !asks ? null : await setAsk(bot);
    const r = why === null ? await askBot((c) => c.AddVaultKey({ name: name.trim(), host: to, secret: secret.trim(), ...(bot === undefined ? {} : { botId: bot.id }) })) : { ok: false as const, why };
    const after = r.ok && bot !== undefined && bot.asks.keys && !asks ? await setAsk(bot) : null;
    if (after !== null) pushNoticeToast(`The key is there, and the bot asks before it changes something with it. ${after}`);
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.why);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="add-key" showCloseButton={false} className="gap-5 rounded-dialog border-sidebar-line bg-bg sm:max-w-md">
        <DialogHeader className="gap-1">
          <DialogTitle>Add a key</DialogTitle>
          <DialogDescription>Aftermath adds it on the way out. The bot never sees it.</DialogDescription>
        </DialogHeader>
        <div aria-hidden="true" className="flex h-22 items-center justify-center gap-3 rounded-card bg-surface">
          {bot === undefined ? (
            <span className="flex size-10 items-center justify-center rounded-lg bg-s3-fill-2 text-text-muted">
              <Icon name="agent" size="md" />
            </span>
          ) : (
            <BotAvatar look={bot.look} className="size-10" />
          )}
          <span className="w-10 border-t-2 border-dashed border-control-ring" />
          <span className="flex size-10 items-center justify-center rounded-full bg-text text-bg">
            <Icon name="key" size="md" />
          </span>
          <span className="w-10 border-t-2 border-text" />
          <span className="max-w-40 truncate font-mono text-ui-sm text-text">{to ?? "one address"}</span>
        </div>
        <div className="flex flex-col gap-4">
          <Labelled label="Name">
            <Input
              autoFocus
              data-testid="add-key-name"
              maxLength={KEY_NAME_MAX}
              placeholder="Stripe"
              value={name}
              onChange={(e) => {
                const next = e.target.value;
                const known = (n: string) => KEY_SERVICES.find((s) => s.name.toLowerCase() === n.trim().toLowerCase())?.host ?? "";
                // A known service brings its address, until another is typed.
                if (host === known(name)) setHost(known(next));
                setName(next);
              }}
              className="text-ui-base text-text"
            />
          </Labelled>
          <Labelled label="Key">
            <SecretInput testId="add-key-secret" label="Key" value={secret} onChange={setSecret} onEnter={() => void add()} />
          </Labelled>
          <Labelled label="Only for">
            <Input
              data-testid="add-key-host"
              placeholder="api.stripe.com"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onBlur={() => {
                if (to !== null) setHost(to);
                if (to !== null && name.trim() === "") setName(keyServiceOf(to)?.name ?? "");
              }}
              className="text-ui-base text-text"
            />
          </Labelled>
          {bot === undefined ? null : (
            <Labelled label="When it changes something">
              <Select value={asks ? "asks" : "does"} onValueChange={(v) => setAsks(v === "asks")}>
                <SelectTrigger data-testid="add-key-asks" aria-label="When it changes something" className="w-full text-ui-base text-text">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="asks">Asks you</SelectItem>
                  <SelectItem value="does">Just does it</SelectItem>
                </SelectContent>
              </Select>
            </Labelled>
          )}
        </div>
        {error === null ? null : (
          <p role="alert" data-testid="add-key-error" className="m-0 text-ui-base text-danger-text">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" data-testid="add-key-save" variant="primary" disabled={!ready || busy} onClick={() => void add()}>
            Add key
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The same key with a new value: it stays on where it was. */
export function ReplaceKey({ vaultKey, onClose }: { readonly vaultKey: VaultKey; readonly onClose: () => void }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    if (busy || keySecretProblem(secret.trim()) !== null) return;
    setBusy(true);
    const r = await askBot((c) => c.ReplaceVaultKey({ keyId: vaultKey.id, secret: secret.trim() }));
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.why);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="replace-key" showCloseButton={false} className="gap-5 rounded-dialog border-sidebar-line bg-bg sm:max-w-md">
        <DialogHeader className="gap-1">
          <DialogTitle>{`New ${vaultKey.name} key`}</DialogTitle>
          <DialogDescription>{`It takes the place of the old one. Only for ${vaultKey.host}.`}</DialogDescription>
        </DialogHeader>
        <SecretInput autoFocus testId="replace-key-secret" label="Key" placeholder="Paste the key" value={secret} onChange={setSecret} onEnter={() => void save()} />
        {error === null ? null : (
          <p role="alert" className="m-0 text-ui-base text-danger-text">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" data-testid="replace-key-save" variant="primary" disabled={busy || keySecretProblem(secret.trim()) !== null} onClick={() => void save()}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
