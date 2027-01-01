import type { Bot } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { useThreadMeta } from "@/data/store";
import { openNewBot, openThread } from "@/dock/dock-store";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";
import { HEAD_BUTTON, ListSwitch } from "@/shell/list-switch";
import { shortAgo } from "@/shell/sidebar-details";
import { ROW_FOCUS } from "@/shell/sidebar-rows";
import { BotAvatar, BotWorking, NeedsStar } from "./bot-avatar";
import { botLine, botName, isGrey, isSetUp } from "./bot-words";
import { DeleteBot } from "./delete-bot";
import { useIsHostOwner } from "@/remote/remote-config";
import { askToEdit, useBots } from "./bots-store";

/* The sidebar's other list: the bots, each with what it did last. */

function BotRow({ bot, active, now }: { readonly bot: Bot; readonly active: boolean; readonly now: number }) {
  const line = botLine(bot, useThreadMeta(bot.threadId));
  const grey = isGrey(bot);
  const [deleting, setDeleting] = useState(false);
  const open = (): void => openThread(bot.threadId, bot.projectId);
  const row = (
    <button
      type="button"
      data-testid="bot-row"
      data-nav-row=""
      data-bot-id={bot.id}
      data-state={line.state}
      aria-current={active ? "true" : undefined}
      onClick={open}
      className={cn("flex h-13 w-full items-center gap-3 rounded-lg px-2.5 text-left hover:bg-s3-fill", active && "bg-s3-fill-2 hover:bg-s3-fill-2", ROW_FOCUS)}
    >
      <BotAvatar look={bot.look} grey={grey} className="size-8.5" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("truncate text-ui-row leading-4.5 font-medium", grey ? "text-text-muted" : "text-text")}>{botName(bot)}</span>
        <span data-testid="bot-row-line" className={cn("truncate text-ui-sm leading-4", line.state === "needs-you" ? "bot-needs" : "text-s3-muted")}>
          {line.text}
        </span>
      </span>
      {line.state === "needs-you" ? <NeedsStar /> : line.state === "working" && !grey ? <BotWorking look={bot.look} /> : <span className="self-start pt-2 text-ui-xs text-s3-muted tabular-nums">{shortAgo(new Date(bot.lastAt).toISOString(), now)}</span>}
    </button>
  );
  // Only its owner changes it.
  if (bot.owner !== undefined) return row;
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
        <ContextMenuContent>
          {isSetUp(bot) ? (
            <ContextMenuItem
              data-testid="bot-menu-edit"
              onSelect={() => {
                askToEdit(bot.threadId);
                open();
              }}
            >
              <Icon name="tweaks" />
              Edit
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem data-testid="bot-menu-delete" variant="destructive" onSelect={() => setDeleting(true)}>
            <Icon name="delete" />
            Delete
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <DeleteBot bot={bot} open={deleting} onClose={() => setDeleting(false)} />
    </>
  );
}

export function BotsSection({ projectIds, projectId, activeThreadId }: { readonly projectIds: ReadonlySet<string>; readonly projectId: string | null; readonly activeThreadId: string | null | undefined }) {
  const owner = useIsHostOwner();
  const all = useBots();
  const now = useNow();
  const bots = useMemo(() => all.filter((b) => projectIds.has(b.projectId)).sort((a, b) => b.lastAt - a.lastAt), [all, projectIds]);
  /** One that has no name yet is still the new one. */
  const open = (): void => {
    const waits = bots.find((b) => b.owner === undefined && b.setup.step === "name" && (projectId === null || b.projectId === projectId));
    if (waits === undefined) openNewBot(projectId);
    else openThread(waits.threadId, waits.projectId);
  };
  return (
    <section data-testid="sidebar-bots" aria-label="Bots" className="flex shrink-0 grow flex-col gap-0.5">
      <div className="flex h-7 shrink-0 items-center gap-0.5 pr-0.5 pl-2.5">
        <ListSwitch />
        {owner ? (
          <button type="button" data-testid="new-bot-open" aria-label="New bot" title="New bot" onClick={open} className={HEAD_BUTTON}>
            <Icon name="add" size="sm" />
          </button>
        ) : null}
      </div>
      <div className="mt-1 flex flex-col gap-0.5">
        {bots.length === 0 ? <p className="m-0 px-2.5 text-ui-sm leading-8 text-s3-muted">No bots yet</p> : bots.map((b) => <BotRow key={b.id} bot={b} active={b.threadId === activeThreadId} now={now} />)}
      </div>
    </section>
  );
}
