import { type Bot, BOT_TOOLS, botTool, keySecretProblem } from "@aftermath/contracts";
import { useState } from "react";
import { ASK_CARD_CLASS } from "@/chat/ask-card";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { respond } from "@/data/store";
import type { PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { SecretInput } from "./add-key";
import { BotAvatar, NeedsStar } from "./bot-avatar";
import { keyAsk } from "./bot-words";
import { askBot, changeBot } from "./bots-store";

type Ask = Extract<PartView, { kind: "approval" }>;
export const isKeyAsk = (part: Ask): boolean => part.toolName === botTool(BOT_TOOLS.useKey);

/** What a key would be used for, and the request itself: the bot's words alone are never all there is to go by. */
export function KeyAskLines({ part }: { readonly part: Ask }) {
  const { key, request, body } = keyAsk(part.input);
  return (
    <>
      <p className="m-0 flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
        <Icon name="key" size="sm" className="shrink-0" aria-hidden="true" />
        <span className="shrink-0">{key}</span>
        <code data-testid="bot-key-request" className="min-w-0 font-mono text-ui-sm [overflow-wrap:anywhere]">
          {request}
        </code>
      </p>
      {body === null ? null : (
        <details className="text-ui-base text-text-muted">
          <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">What is sent</summary>
          <pre data-testid="bot-key-body" className="m-0 mt-1.5 max-h-40 overflow-auto rounded-md bg-s3-fill p-2.5 font-mono text-ui-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-text">
            {body}
          </pre>
        </details>
      )}
    </>
  );
}

/** Its owner is asked before a key changes something. */
export function KeyAsk({ bot, part }: { readonly bot: Bot; readonly part: Ask }) {
  const [sending, setSending] = useState(false);
  const { title, yes } = keyAsk(part.input);
  const answer = (decision: "approve" | "deny"): void => {
    setSending(true);
    void respond(bot.threadId, part.requestId, decision).finally(() => setSending(false));
  };
  return (
    <div data-testid="bot-key-ask" className={cn(ASK_CARD_CLASS, "flex-row gap-5")}>
      <BotAvatar look={bot.look} className="size-13" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 flex min-w-0 items-center gap-2 text-ui-md font-semibold text-text">
          <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
          <NeedsStar />
        </p>
        <KeyAskLines part={part} />
        <div className="mt-2 flex gap-2">
          <Button type="button" data-testid="bot-key-yes" size="sm" variant="primary" disabled={sending} onClick={() => answer("approve")}>
            <Icon name="check" size="sm" aria-hidden="true" />
            {yes}
          </Button>
          <Button type="button" data-testid="bot-key-no" size="sm" variant="chip" disabled={sending} onClick={() => answer("deny")}>
            <Icon name="close" size="sm" aria-hidden="true" />
            No
          </Button>
        </div>
      </div>
    </div>
  );
}

/** A key it does not have: pasted here, it goes on. */
export function NeedsKey({ bot }: { readonly bot: Bot }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wish = bot.keyWish;
  if (wish === null) return null;
  const { keyId } = wish;
  const run = async (f: () => Promise<string | null>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(await f());
    setBusy(false);
  };
  const save = (): void =>
    void run(async () => {
      const why = keySecretProblem(secret.trim());
      if (why !== null) return why;
      const r = await askBot((c) => c.AddVaultKey({ name: wish.name, host: wish.host, secret: secret.trim(), botId: bot.id }));
      return r.ok ? null : r.why;
    });
  return (
    <div data-testid="bot-needs-key" className={cn(ASK_CARD_CLASS, "mb-2 flex-row gap-5")}>
      <BotAvatar look={bot.look} className="size-13" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 flex items-center gap-2 text-ui-md font-semibold text-text">
          {keyId === null ? `I need a ${wish.name} key` : `Can I use your ${wish.name} key?`}
          <NeedsStar />
        </p>
        <p className="m-0 text-ui-base [overflow-wrap:anywhere] text-text-muted">
          {`${/[.!?]$/.test(wish.why) ? wish.why : `${wish.why}.`} Only for `}
          <span className="text-text">{wish.host}</span>.
        </p>
        {error === null ? null : (
          <p role="alert" className="m-0 text-ui-base text-danger-text">
            {error}
          </p>
        )}
        <div className="mt-2 flex items-center gap-2">
          {keyId === null ? (
            <>
              <SecretInput testId="bot-needs-key-secret" label={`${wish.name} key`} placeholder="Paste the key" value={secret} onChange={setSecret} onEnter={save} />
              <Button type="button" data-testid="bot-needs-key-save" size="sm" variant="primary" disabled={busy || secret.trim() === ""} onClick={save}>
                Save
              </Button>
            </>
          ) : (
            <Button type="button" data-testid="bot-needs-key-allow" size="sm" variant="primary" disabled={busy} onClick={() => void run(() => changeBot((c) => c.SetBotKey({ botId: bot.id, keyId, on: true })))}>
              <Icon name="check" size="sm" aria-hidden="true" />
              Allow
            </Button>
          )}
          <Button type="button" data-testid="bot-needs-key-later" size="sm" variant="quiet" disabled={busy} onClick={() => void run(() => changeBot((c) => c.DropBotKeyWish({ botId: bot.id })))}>
            Not now
          </Button>
        </div>
      </div>
    </div>
  );
}
