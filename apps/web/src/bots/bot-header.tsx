import type { Bot } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { Avatar } from "@/components/ui/avatar";
import { firstName } from "@/lib/first-name";
import { BotAvatar } from "./bot-avatar";
import { BotShare } from "./bot-share";
import { botName, isGrey, isSetUp } from "./bot-words";

/** Over a bot's conversation: who it is, and the way to change it once it is set up. */
export function BotHeader({ bot, editing, onEdit }: { readonly bot: Bot; readonly editing: boolean; readonly onEdit: () => void }) {
  return (
    <header data-testid="bot-header" className="flex h-12 shrink-0 items-center gap-2.5 overflow-hidden border-b border-sidebar-line pr-3.5 pl-5 whitespace-nowrap">
      <BotAvatar look={bot.look} grey={isGrey(bot)} className="size-6" />
      <h2 data-testid="bot-header-name" className="m-0 min-w-0 truncate text-ui-dialog font-bold text-text">
        {botName(bot)}
      </h2>
      {bot.name === "" || bot.role === "" ? null : <span className="min-w-0 truncate text-ui-base text-text-muted">{bot.role}</span>}
      {bot.owner === undefined ? null : (
        <span data-testid="bot-header-owner" className="flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
          <Avatar name={bot.owner.name || "Owner"} size="xs" />
          <span className="truncate">{bot.owner.name === "" ? "Shared with you" : `${firstName(bot.owner.name)}'s bot`}</span>
        </span>
      )}
      <span aria-hidden="true" className="ml-auto" />
      {isSetUp(bot) && bot.owner === undefined ? <BotShare bot={bot} /> : null}
      {isSetUp(bot) && bot.owner === undefined ? (
        <Button type="button" variant="quiet" size="row" data-testid="bot-header-edit" aria-pressed={editing} onClick={onEdit} className={cn("px-3", editing && "bg-s3-fill-2 text-text")}>
          <Icon name="tweaks" size="sm" aria-hidden="true" />
          Edit
        </Button>
      ) : null}
    </header>
  );
}
