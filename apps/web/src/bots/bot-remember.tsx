import type { Bot } from "@aftermath/contracts";
import { useState } from "react";
import { ASK_CARD_CLASS } from "@/chat/ask-card";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { BotAvatar, NeedsStar } from "./bot-avatar";
import { changeBot } from "./bots-store";

/** What the bot would like to remember: kept only with its owner's yes. One at a time. */
export function BotRemember({ bot }: { readonly bot: Bot }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = bot.memory.find((m) => m.proposed);
  if (asked === undefined) return null;
  const over = bot.memory.filter((m) => asked.replaces.includes(m.id));
  const answer = async (keep: boolean): Promise<void> => {
    setBusy(true);
    setError(await changeBot((c) => c.AnswerBotMemory({ botId: bot.id, memoryId: asked.id, keep })));
    setBusy(false);
  };
  return (
    <div data-testid="bot-remember" className={cn(ASK_CARD_CLASS, "mb-2 flex-row gap-4")}>
      <BotAvatar look={bot.look} className="size-10" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 flex items-center gap-2 text-ui-md font-semibold text-text">
          Should I remember this?
          <NeedsStar />
        </p>
        <p className="m-0 text-ui-base [overflow-wrap:anywhere] text-text">{asked.text}</p>
        {over.length === 0 ? null : <p className="m-0 text-ui-base [overflow-wrap:anywhere] text-text-muted">{`In place of: ${over.map((m) => m.text).join(" ")}`}</p>}
        {error === null ? null : (
          <p role="alert" className="m-0 text-ui-base text-danger-text">
            {error}
          </p>
        )}
        <div className="mt-2 flex gap-2">
          <Button type="button" data-testid="bot-remember-yes" size="sm" variant="primary" disabled={busy} onClick={() => void answer(true)}>
            <Icon name="check" size="sm" aria-hidden="true" />
            Remember
          </Button>
          <Button type="button" data-testid="bot-remember-no" size="sm" variant="chip" disabled={busy} onClick={() => void answer(false)}>
            <Icon name="close" size="sm" aria-hidden="true" />
            No
          </Button>
        </div>
      </div>
    </div>
  );
}
