import type { Bot } from "@aftermath/contracts";
import { type ReactNode, useCallback, useState } from "react";
import { ASK_CARD_CLASS } from "@/chat/ask-card";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { interrupt, respond } from "@/data/store";
import type { PartView, ThreadView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { firstName } from "@/lib/first-name";
import { NeedsStar } from "./bot-avatar";
import { useBotOwner } from "./bot-people";
import { isKeyAsk, KeyAsk, KeyAskLines } from "./bot-key-asks";
import { botAsk, botAskedFor, issueTitleIn, ownerFirst } from "./bot-words";

type Ask = Extract<PartView, { kind: "approval" }>;

const numberOf = (part: Ask): number | null => {
  const n = Number((part.input as { readonly number?: unknown } | null)?.number);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** For the owner: what someone else wants from the bot, with their face. */
function TheyWant({ bot, part, name, seed }: { readonly bot: Bot; readonly part: Ask; readonly name: string; readonly seed: string }) {
  const [sending, setSending] = useState(false);
  const number = numberOf(part);
  const title = useThreadSelector(bot.threadId, useCallback((view: ThreadView) => (number === null ? null : issueTitleIn(view.turns, number)), [number]));
  const { yes, line } = botAskedFor(part.toolName, part.input);
  const answer = (decision: "approve" | "deny"): void => {
    setSending(true);
    void respond(bot.threadId, part.requestId, decision).finally(() => setSending(false));
  };
  const what = (botAsk(part.toolName, part.input)?.title ?? "Go on?").replace(/\?$/, "");
  return (
    <div data-testid="bot-they-want" data-tool={part.toolName} className={cn(ASK_CARD_CLASS, "flex-row gap-5")}>
      <Avatar name={name} seed={seed} className="size-13 text-ui-dialog" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 flex min-w-0 items-center gap-2 text-ui-md font-semibold text-text">
          <span className="min-w-0 [overflow-wrap:anywhere]">{`${firstName(name)} wants to ${what.charAt(0).toLowerCase()}${what.slice(1)}`}</span>
          <NeedsStar />
        </p>
        {title === null ? null : <p className="m-0 text-ui-base [overflow-wrap:anywhere] text-text-muted">{title}</p>}
        {isKeyAsk(part) ? <KeyAskLines part={part} /> : line === null ? null : <p className="m-0 max-h-40 overflow-y-auto text-ui-base whitespace-pre-wrap [overflow-wrap:anywhere] text-text">{line}</p>}
        <div className="mt-2 flex gap-2">
          <Button type="button" data-testid="bot-they-want-yes" size="sm" variant="primary" disabled={sending} onClick={() => answer("approve")}>
            <Icon name="check" size="sm" aria-hidden="true" />
            {yes}
          </Button>
          <Button type="button" data-testid="bot-they-want-no" size="sm" variant="chip" disabled={sending} onClick={() => answer("deny")}>
            <Icon name="close" size="sm" aria-hidden="true" />
            No
          </Button>
        </div>
      </div>
    </div>
  );
}

/** For someone it is shared with: it waits for its owner. What they asked themselves can be taken back. */
function Waiting({ bot, part, mine }: { readonly bot: Bot; readonly part: Ask; readonly mine: boolean }) {
  const owner = useBotOwner(bot);
  const [sending, setSending] = useState(false);
  return (
    <div data-testid="bot-waiting" className={cn(ASK_CARD_CLASS, "flex-row items-center gap-3")}>
      <Avatar name={owner.name} seed={owner.seed} size="md" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="m-0 text-ui-md font-semibold text-text">{`Waiting for ${ownerFirst(bot)}`}</p>
        <p className="m-0 text-ui-base text-text-muted">{`${botAskedFor(part.toolName, part.input).needs} needs a yes from the owner.`}</p>
      </div>
      {mine ? (
        <Button
          type="button"
          data-testid="bot-take-back"
          size="sm"
          variant="quiet"
          disabled={sending}
          onClick={() => {
            setSending(true);
            void interrupt(bot.threadId).finally(() => setSending(false));
          }}
        >
          Take back
        </Button>
      ) : null}
    </div>
  );
}

/** What a shared bot waits for, over its composer; `other` draws what its owner is asked otherwise. */
export function BotAsked({ bot, pending, other }: { readonly bot: Bot; readonly pending: ReadonlyArray<Ask>; readonly other: (part: Ask) => ReactNode }) {
  const actor = useThreadSelector(
    bot.threadId,
    useCallback((view: ThreadView) => view.turns.findLast((t) => t.state === "running")?.userActor ?? null, []),
  );
  const me = bot.people[0]?.accountId;
  return (
    <section data-testid="pending-approvals" aria-label="Pending approvals" className="mb-2 flex max-h-[60vh] flex-col gap-2 overflow-y-auto rounded-card">
      {pending.map((part) =>
        bot.owner !== undefined ? (
          <Waiting key={part.requestId} bot={bot} part={part} mine={actor?.accountId === me} />
        ) : actor !== null && bot.people.some((p) => p.accountId === actor.accountId) && botAsk(part.toolName, part.input) !== null ? (
          <TheyWant key={part.requestId} bot={bot} part={part} name={actor.name} seed={actor.accountId} />
        ) : (
          <div key={part.requestId}>{isKeyAsk(part) ? <KeyAsk bot={bot} part={part} /> : other(part)}</div>
        ),
      )}
    </section>
  );
}
