import type { Actor, Bot } from "@aftermath/contracts";
import { Avatar } from "@/components/ui/avatar";
import { firstName } from "@/lib/first-name";
import { useSignIn } from "@/settings/sign-in-section";

/* The people of a shared bot, and who wrote each message in its conversation. */

/** Someone beside its owner has it: messages say who wrote them. */
export const isShared = (bot: Pick<Bot, "owner" | "people">): boolean => bot.owner !== undefined || bot.people.length > 0;

export interface Person {
  readonly name: string;
  readonly seed: string;
}
/** The bot's owner as whoever looks may know them: the owner themselves by their account. */
export const useBotOwner = (bot: Pick<Bot, "owner">): Person => {
  const { state } = useSignIn();
  if (bot.owner !== undefined) return { name: bot.owner.name || "Owner", seed: bot.owner.name || "Owner" };
  const name = state.signedIn ? state.name || state.email || "You" : "You";
  return { name, seed: (state.signedIn ? state.email : null) ?? name };
};
const useAuthor = (bot: Bot, actor: Actor | null): Person => {
  const owner = useBotOwner(bot);
  return actor === null ? owner : { name: actor.name, seed: actor.accountId };
};

export function BotAuthorName({ bot, actor }: { readonly bot: Bot; readonly actor: Actor | null }) {
  return (
    <span data-testid="bot-author" className="mr-10 max-w-[72%] truncate text-ui-base text-text-muted">
      {firstName(useAuthor(bot, actor).name)}
    </span>
  );
}
/** Beside the message, in its own column. */
export function BotAuthorAvatar({ bot, actor }: { readonly bot: Bot; readonly actor: Actor | null }) {
  const { name, seed } = useAuthor(bot, actor);
  return <Avatar name={name} seed={seed} size="row" className="absolute top-0 -right-10 size-7.5" />;
}
