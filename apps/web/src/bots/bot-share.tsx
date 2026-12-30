import type { Bot, BotCan, BotCandidate } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useProject } from "@/data/store";
import { cn } from "@/lib/utils";
import { openSettingsTab } from "@/settings/settings-store";
import { useBotOwner } from "./bot-people";
import { botName } from "./bot-words";
import { askBot, changeBot } from "./bots-store";

/*
 * Share a bot: only its owner sees it until they add someone here. People who have the bot's
 * project can be added; anyone else is let into the project first.
 */

const CAN: ReadonlyArray<{ readonly id: BotCan; readonly icon: IconName; readonly label: string; readonly note: string }> = [
  { id: "ask", icon: "chatCircle", label: "Can ask", note: "Gets answers, changes nothing" },
  { id: "work", icon: "accounts", label: "Works with it", note: "Gives it work, you say yes to changes" },
];
const FACES = 3;

function Person({ name, seed, note, children, ...props }: { readonly name: string; readonly seed: string; readonly note: string | null; readonly children: ReactNode; readonly "data-testid"?: string }) {
  return (
    <div {...props} className="flex min-h-11.5 items-center gap-3">
      <Avatar name={name} seed={seed} size="md" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui-md font-medium text-text">{name}</span>
        {note === null ? null : <span className="truncate text-ui-sm text-text-muted">{note}</span>}
      </span>
      {children}
    </div>
  );
}

/** Those it could be shared with whose name or email has what is typed; an email typed in full first. */
export const matching = (people: ReadonlyArray<BotCandidate>, typed: string): ReadonlyArray<BotCandidate> => {
  const q = typed.trim().toLocaleLowerCase();
  if (q === "") return people;
  const whole = people.filter((p) => p.email?.toLocaleLowerCase() === q);
  return whole.length > 0 ? whole : people.filter((p) => p.name.toLocaleLowerCase().includes(q) || p.email?.toLocaleLowerCase().includes(q) === true);
};

function SharePanel({ bot, close }: { readonly bot: Bot; readonly close: () => void }) {
  const owner = useBotOwner(bot);
  const project = useProject(bot.projectId)?.name ?? "this project";
  const [people, setPeople] = useState<ReadonlyArray<BotCandidate> | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void askBot((c) => c.ListBotPeople({ botId: bot.id })).then((r) => {
      if (!live) return;
      if (r.ok) setPeople(r.value);
      else setError(r.why);
    });
    return () => {
      live = false;
    };
  }, [bot.id, bot.people]);
  const set = async (accountId: string, can: BotCan | null): Promise<void> => {
    setBusy(true);
    setError(await changeBot((c) => c.SetBotPerson({ botId: bot.id, accountId, can })));
    setBusy(false);
    setTyped("");
  };
  const has = (people ?? []).filter((p) => p.can !== null);
  const others = (people ?? []).filter((p) => p.can === null);
  const found = matching(others, typed);
  const asked = typed.trim();
  const already = asked !== "" && found.length === 0 && matching(has, typed).length > 0;
  /** Nobody to add by that name, or nobody at all: they need the project first. */
  const missing = people !== null && found.length === 0 && !already && (asked !== "" || people.length === 0);
  return (
    <>
      <div className="flex flex-col gap-3 px-5 pt-5 pb-4">
        <h3 className="m-0 text-ui-dialog font-semibold text-text">{`Share ${botName(bot)}`}</h3>
        <form
          className="flex h-10.5 items-center gap-2.5 rounded-lg border border-input bg-s3-fill/40 pr-1.5 pl-3.5 focus-within:border-ring"
          onSubmit={(e) => {
            e.preventDefault();
            if (asked !== "" && found.length === 1) void set(found[0]!.accountId, "ask");
          }}
        >
          <Icon name="search" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
          <input
            data-testid="bot-share-find"
            aria-label="Name or email"
            placeholder="Name or email"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-ui-md text-text outline-none placeholder:text-text-muted"
          />
          <Button type="submit" data-testid="bot-share-invite" size="sm" variant="chip" disabled={busy || asked === "" || found.length !== 1}>
            Invite
          </Button>
        </form>
        {has.length === 0 ? null : (
          <div className="flex flex-col">
            <Person name={owner.name} seed={owner.seed} note={owner.name === "You" ? null : "You"}>
              <span className="pr-2 text-ui-base text-text-muted">Owner</span>
            </Person>
            {has.map((p) => (
              <Person key={p.accountId} data-testid="bot-share-person" name={p.name} seed={p.accountId} note={p.email}>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" data-testid="bot-share-can" size="sm" variant="quiet" disabled={busy} aria-label={`What ${p.name} may do`} className="data-[state=open]:bg-s3-fill-2 data-[state=open]:text-text">
                      {CAN.find((c) => c.id === p.can)?.label}
                      <Icon name="chevronDown" size="sm" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    {CAN.map((c) => (
                      <DropdownMenuItem key={c.id} data-testid={`bot-share-${c.id}`} icon={<Icon name={c.icon} size="sm" />} description={c.note} meta={p.can === c.id ? <Icon name="check" size="sm" aria-label="Now" /> : undefined} onSelect={() => p.can !== c.id && void set(p.accountId, c.id)}>
                        {c.label}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem data-testid="bot-share-remove" variant="destructive" icon={<Icon name="accountRemove" size="sm" />} onSelect={() => void set(p.accountId, null)}>
                      Remove
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Person>
            ))}
          </div>
        )}
        {found.length === 0 ? null : (
          <div className="flex flex-col">
            <h4 className="m-0 mb-1 text-ui-sm font-normal text-text-muted">Your team</h4>
            {found.map((p) => (
              <Person key={p.accountId} data-testid="bot-share-candidate" name={p.name} seed={p.accountId} note={p.email}>
                <Button type="button" data-testid="bot-share-add" aria-label={`Add ${p.name}`} size="sm" variant="chip" disabled={busy} onClick={() => void set(p.accountId, "ask")}>
                  <Icon name="add" size="sm" aria-hidden="true" />
                  Add
                </Button>
              </Person>
            ))}
          </div>
        )}
        {already ? <p className="m-0 text-ui-base text-text-muted">They already have it.</p> : null}
        {missing ? (
          <div data-testid="bot-share-missing" className="flex items-center gap-3">
            <p className="m-0 min-w-0 flex-1 text-ui-base text-text-muted">{asked === "" ? `Nobody else has ${project} yet.` : `Nobody by that name has ${project}.`}</p>
            <Button
              type="button"
              data-testid="bot-share-let-in"
              size="sm"
              variant="chip"
              onClick={() => {
                close();
                openSettingsTab("remote");
              }}
            >
              Let someone in
            </Button>
          </div>
        ) : null}
        {error === null ? null : (
          <p role="alert" className="m-0 text-ui-base text-danger-text">
            {error}
          </p>
        )}
      </div>
      <p data-testid="bot-share-seen" className="m-0 flex h-12 items-center gap-2.5 border-t border-sidebar-line px-5 text-ui-base text-text-muted">
        <Icon name="lock" size="sm" aria-hidden="true" />
        {bot.people.length === 0 ? "Only you see it now" : "Only these people see it"}
      </p>
    </>
  );
}

export function BotShare({ bot }: { readonly bot: Bot }) {
  const [open, setOpen] = useState(false);
  const more = bot.people.length - FACES;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="quiet" size="row" data-testid="bot-header-share" title={bot.people.length === 0 ? undefined : `Shared with ${bot.people.map((p) => p.name).join(", ")}`} className="px-3 data-[state=open]:bg-s3-fill-2 data-[state=open]:text-text">
          {bot.people.length === 0 ? (
            <Icon name="accountAdd" size="sm" aria-hidden="true" />
          ) : (
            <span data-testid="bot-header-people" className="-ml-1 flex items-center">
              {bot.people.slice(0, FACES).map((p, i) => (
                <Avatar key={p.accountId} name={p.name} seed={p.accountId} className={cn("ring-2 ring-surface", i > 0 && "-ml-1.5")} />
              ))}
              {more > 0 ? <span className="ml-1 text-ui-xs tabular-nums">{`+${more}`}</span> : null}
            </span>
          )}
          Share
        </Button>
      </PopoverTrigger>
      <PopoverContent data-testid="bot-share" align="end" className="w-99 p-0">
        <SharePanel bot={bot} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
