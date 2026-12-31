import { type Bot, BOT_TOOLS, type BotCause, type BotItem, botItemsOf, botTool } from "@aftermath/contracts";
import { useCallback } from "react";
import { stringField } from "@/chat/steps";
import { Icon } from "@/components/ui/icon";
import { getThreadMeta } from "@/data/store";
import type { PartView, ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { openThread } from "@/dock/dock-store";
import { BotAvatar } from "./bot-avatar";
import { BotItems, FixBugs } from "./bot-items";
import { botName, CAUSE_ICON, isSetUp, jobStands, keysUsed, type SetupPlace, setupPlaceOf } from "./bot-words";
import { useBot, useBots } from "./bots-store";

/* A bot's turn, where it differs from a thread's: what started it, the list it shows, who it gave something to. */

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const NONE: SetupPlace = { talk: false, settled: false, ready: false, last: false };
const same = (a: SetupPlace, b: SetupPlace): boolean => a.talk === b.talk && a.settled === b.settled && a.ready === b.ready && a.last === b.last;
export const useSetupPlace = (bot: Bot | undefined, threadId: string, turnId: string): SetupPlace => {
  const is = bot !== undefined;
  const setUp = is && isSetUp(bot);
  const stands = is && jobStands(bot);
  return useThreadSelector(threadId, useCallback((view: ThreadView) => (is ? setupPlaceOf(view.turns, turnId, setUp, stands) : NONE), [is, turnId, setUp, stands]), same);
};

const LINE = "flex min-h-6 max-w-full min-w-0 items-center gap-2 self-start text-ui-base text-text-muted";
const LINK = "rounded-sm outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring";

/** What set it off: an issue, the time, another bot, its own finished work. */
export function BotCauseLine({ cause, at }: { readonly cause: BotCause; readonly at: number | undefined }) {
  const from = useBot(cause.botId);
  const { url, threadId } = cause;
  const thread = threadId === undefined ? undefined : getThreadMeta(threadId);
  const go = url?.startsWith("https://") === true ? () => void window.open(url, "_blank", "noopener,noreferrer") : from !== undefined ? () => openThread(from.threadId, from.projectId) : thread !== undefined ? () => openThread(thread.id, thread.projectId) : null;
  const words = (
    <>
      {from === undefined ? <Icon name={CAUSE_ICON[cause.kind]} size="sm" className="shrink-0" aria-hidden="true" /> : <BotAvatar look={from.look} className="size-4.5" />}
      <span className="min-w-0 truncate">
        {cause.kind === "bot" ? `From ${from === undefined ? "another bot" : botName(from)}: ` : cause.kind === "work" ? "Finished: " : null}
        {cause.number === undefined ? null : `#${cause.number} `}
        <span className="text-text">{cause.title}</span>
        {cause.more === undefined ? null : ` and ${cause.more} more`}
      </span>
      {at === undefined ? null : <span className="shrink-0 tabular-nums">{time.format(at)}</span>}
    </>
  );
  return go === null ? (
    <div data-testid="bot-cause" data-kind={cause.kind} className={LINE}>
      {words}
    </div>
  ) : (
    <button type="button" data-testid="bot-cause" data-kind={cause.kind} onClick={go} className={`${LINE} ${LINK}`}>
      {words}
    </button>
  );
}

const toolsOf = (turn: TurnView, name: string): ReadonlyArray<Extract<PartView, { kind: "tool" }>> =>
  turn.parts.filter((p): p is Extract<PartView, { kind: "tool" }> => p.kind === "tool" && p.name === botTool(name) && p.output !== null && !p.isError);

/** Beside how long it worked: "Used Stripe". */
export function KeysUsed({ turn }: { readonly turn: TurnView }) {
  const keys = keysUsed(turn.parts);
  return keys.length === 0 ? null : (
    <span data-testid="bot-keys-used" className="ml-4 flex min-w-0 items-center gap-1.5 text-ui-base text-text-muted">
      <Icon name="key" size="sm" className="shrink-0" aria-hidden="true" />
      <span className="truncate">{`Used ${keys.join(", ")}`}</span>
    </span>
  );
}

/** After what it said: its list, and what it gave to another bot. */
export function BotShown({ bot, turn, last }: { readonly bot: Bot; readonly turn: TurnView; readonly last: boolean }) {
  const bots = useBots();
  const items: ReadonlyArray<BotItem> = botItemsOf(toolsOf(turn, BOT_TOOLS.show).at(-1)?.input);
  const handed = toolsOf(turn, BOT_TOOLS.handOver);
  if (items.length === 0 && handed.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-3">
      {items.length === 0 ? null : <BotItems items={items} />}
      {handed.map((p) => {
        const name = stringField(p, "to");
        const to = bots.find((b) => b.name === name && b.projectId === bot.projectId);
        const words = (
          <>
            {to === undefined ? <Icon name="agent" size="sm" aria-hidden="true" /> : <BotAvatar look={to.look} className="size-4.5" />}
            <span className="min-w-0 truncate">
              {`Handed to ${name}: `}
              <span className="text-text">{stringField(p, "title")}</span>
            </span>
          </>
        );
        return to === undefined ? (
          <div key={p.toolCallId} data-testid="bot-handed" className={LINE}>
            {words}
          </div>
        ) : (
          <button key={p.toolCallId} type="button" data-testid="bot-handed" onClick={() => openThread(to.threadId, to.projectId)} className={`${LINE} ${LINK}`}>
            {words}
          </button>
        );
      })}
      {turn.state !== "running" && last && bot.owner === undefined && turn.cause?.kind !== "try" ? <FixBugs botId={bot.id} threadId={bot.threadId} items={items} /> : null}
    </div>
  );
}
