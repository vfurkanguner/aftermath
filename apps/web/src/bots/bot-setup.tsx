import { BOT_NAME_MAX, type Bot, type BotSetup, type BotWish, botAsksWords, botNameIdeas, botWishWords } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { GITHUB_ACCESS_URL, openWeb, useEventSources } from "@/automations/event-picker";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useProject } from "@/data/store";
import type { TurnView } from "@/data/thread-view";
import { focusActiveComposer } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/outside/outside-dialogs";
import { ConnectForgeButton, ForgeTile } from "@/settings/connect-forge";
import { BotAsksRows } from "./bot-asks";
import { BotAvatar } from "./bot-avatar";
import { anotherLook, LookPicker } from "./bot-look";
import { type SetupPlace } from "./bot-words";
import { changeBot, useBots } from "./bots-store";
import { StartMark } from "./start-mark";

/*
 * A bot's set-up, in its conversation: how it will work, its name, its look, what it still needs,
 * a try and the start. Each piece stands after the turn it follows, and stays there once answered.
 */

const Said = ({ children }: { readonly children: ReactNode }) => <p className="m-0 text-ui-lg text-text">{children}</p>;
const Bubble = ({ children }: { readonly children: ReactNode }) => (
  <div data-testid="bot-answer" className="max-w-[72%] self-end rounded-xl bg-s3-fill px-3.5 py-2.5 text-ui-lg leading-5.25 [overflow-wrap:anywhere] text-text">{children}</div>
);
const Asked = ({ children }: { readonly children: ReactNode }) => <h3 className="m-0 mt-2 text-ui-dialog font-semibold text-text">{children}</h3>;

type Change = Parameters<typeof changeBot>[0];
/** One answer at a time, and why the last one did not work. */
const useAnswer = (): { readonly busy: boolean; readonly give: (f: Change) => Promise<boolean>; readonly why: ReactNode } => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const give = async (f: Change): Promise<boolean> => {
    setBusy(true);
    const why = await changeBot(f);
    setBusy(false);
    setError(why);
    return why === null;
  };
  return {
    busy,
    give,
    why:
      error === null ? null : (
        <p role="alert" data-testid="bot-answer-error" className="m-0 text-ui-base text-danger-text">
          {error}
        </p>
      ),
  };
};

function Working({ bot, children }: { readonly bot: Bot; readonly children: string }) {
  return (
    <div role="status" data-testid="bot-thinking" className="flex items-center gap-3 text-ui-lg text-text">
      <BotAvatar look={bot.look} grey={bot.name === ""} className="size-8" />
      {children}
      <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-3.5 text-text-muted" />
    </div>
  );
}

const Tile = ({ icon, tone }: { readonly icon: IconName; readonly tone: string }) => (
  <span aria-hidden="true" className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", tone)}>
    <Icon name={icon} size="sm" />
  </span>
);

function PlanRow({ mark, label, value, edit }: { readonly mark: ReactNode; readonly label: string; readonly value: string; readonly edit?: ReactNode }) {
  return (
    <div className="flex min-h-14.5 items-center gap-3.5 px-3.5 py-2">
      {mark}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-sm text-text-muted">{label}</span>
        <span className="truncate text-ui-md font-medium text-text">{value}</span>
      </span>
      {edit === undefined ? null : (
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" variant="quiet" size="icon-compact" aria-label={`Change: ${label}`} data-testid={`bot-plan-${label.split(" ")[0]!.toLowerCase()}`}>
              <Icon name="edit" size="sm" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-90 p-3">
            {edit}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

const CHOICES: ReadonlyArray<BotWish> = [{ kind: "issue" }, { kind: "pull-request", when: "opened" }, { kind: "pull-request", when: "check-fails" }];
const sameWish = (a: BotWish, b: BotWish): boolean => a.kind === b.kind && (a.kind !== "pull-request" || b.kind !== "pull-request" || a.when === b.when);

function WishPicker({ bot }: { readonly bot: Bot }) {
  const { wishes } = bot.setup;
  const { give, why, busy } = useAnswer();
  const time = wishes.find((w) => w.kind === "time");
  const [text, setText] = useState(time?.kind === "time" ? time.text : "");
  const set = (next: ReadonlyArray<BotWish>) => give((c) => c.SetBotWishes({ botId: bot.id, wishes: [...next] }));
  const others = wishes.filter((w) => w.kind !== "time");
  const kept = useRef(text.trim());
  const saveTime = (): void => {
    const said = text.trim();
    if (said === kept.current) return;
    kept.current = said;
    void changeBot((c) => c.SetBotWishes({ botId: bot.id, wishes: said === "" ? [...others] : [...others, { kind: "time", text: said }] })).then((error) => {
      if (error === null) return;
      kept.current = "";
      // The picker may be closed by now.
      pushNoticeToast(error);
    });
  };
  // Closed with Escape, the field is gone before it is left.
  const last = useRef(saveTime);
  last.current = saveTime;
  useEffect(() => () => last.current(), []);
  return (
    <div className="flex flex-col gap-1">
      {CHOICES.map((w) => {
        const on = wishes.some((x) => sameWish(x, w));
        return (
          <button key={botWishWords(w)} type="button" role="checkbox" aria-checked={on} disabled={busy} onClick={() => void set(on ? wishes.filter((x) => !sameWish(x, w)) : [...wishes, w])} className="flex h-9 items-center gap-3 rounded-md px-2 text-left text-ui-base text-text outline-none hover:bg-s3-fill focus-visible:bg-s3-fill">
            <Icon name={w.kind === "issue" ? "github" : "pullRequest"} size="sm" className="text-text-muted" aria-hidden="true" />
            <span className="flex-1">{botWishWords(w)}</span>
            {on ? <Icon name="check" size="sm" aria-hidden="true" /> : null}
          </button>
        );
      })}
      <label className="flex h-9 items-center gap-3 rounded-md px-2 text-ui-base text-text focus-within:bg-s3-fill">
        <Icon name="clock" size="sm" className="text-text-muted" aria-hidden="true" />
        <input
          aria-label="At a time"
          placeholder="Every weekday at 9:00"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={saveTime}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveTime();
          }}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-text-muted"
        />
      </label>
      {why}
    </div>
  );
}

function Plan({ bot, open }: { readonly bot: Bot; readonly open: boolean }) {
  const project = useProject(bot.projectId);
  const [first] = bot.setup.wishes;
  return (
    <div data-testid="bot-plan" className="flex flex-col divide-y divide-border rounded-card border border-border bg-surface">
      <PlanRow mark={<StartMark kind={first?.kind ?? "time"} />} label="Starts when" value={bot.setup.wishes.map(botWishWords).join(", ")} edit={open ? <WishPicker bot={bot} /> : undefined} />
      <PlanRow mark={<Tile icon="folder" tone="bg-hue-blue-bg text-hue-blue" />} label="Works in" value={project?.name ?? ""} />
      <PlanRow mark={<Tile icon="ask" tone="bg-hue-amber-bg text-hue-amber" />} label="Asks you first" value={botAsksWords(bot.asks)} edit={open ? <BotAsksRows bot={bot} /> : undefined} />
    </div>
  );
}

const CHIP = "flex h-10 items-center gap-2 rounded-full border border-border bg-surface px-5 text-ui-md font-semibold text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50";

function Names({ bot }: { readonly bot: Bot }) {
  const taken = useBots().map((b) => b.name);
  const { busy, give, why } = useAnswer();
  const [turn, setTurn] = useState(0);
  const [own, setOwn] = useState<string | null>(null);
  const name = (n: string) => give((c) => c.NameBot({ botId: bot.id, name: n }));
  const field = useRef<HTMLInputElement>(null);
  const writing = own !== null;
  useEffect(() => {
    if (writing) field.current?.focus();
  }, [writing]);
  return (
    <>
      <Asked>What will you call me?</Asked>
      {own !== null ? (
        <form
          className="flex h-11 w-full max-w-90 items-center gap-1.5 rounded-full border border-text bg-surface pr-1.5 pl-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (own.trim() !== "" && !busy) void name(own.trim());
          }}
        >
          <input
            ref={field}
            data-testid="bot-name-own"
            aria-label="Its name"
            maxLength={BOT_NAME_MAX}
            value={own}
            onChange={(e) => setOwn(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.preventDefault();
              setOwn(null);
            }}
            className="min-w-0 flex-1 bg-transparent text-ui-md font-semibold text-text outline-none"
          />
          <Button type="button" variant="quiet" size="icon-compact" aria-label="Back to the names" onClick={() => setOwn(null)}>
            <Icon name="close" size="sm" />
          </Button>
          <Button type="submit" data-testid="bot-name-save" variant="primary" size="icon-sm" className="rounded-full" aria-label="Use this name" disabled={busy || own.trim() === ""}>
            <Icon name="check" size="sm" />
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {botNameIdeas(turn, taken).map((n) => (
            <button key={n} type="button" data-testid="bot-name-idea" disabled={busy} onClick={() => void name(n)} className={CHIP}>
              {n}
            </button>
          ))}
          <button type="button" data-testid="bot-name-custom" disabled={busy} onClick={() => setOwn("")} className={CHIP}>
            <Icon name="edit" size="sm" aria-hidden="true" />
            Custom
          </button>
          <Button type="button" variant="quiet" size="icon-compact" data-testid="bot-name-more" aria-label="Other names" onClick={() => setTurn((n) => n + 1)}>
            <Icon name="reload" size="sm" />
          </Button>
        </div>
      )}
      {why}
    </>
  );
}

function Look({ bot }: { readonly bot: Bot }) {
  const { busy, give, why } = useAnswer();
  const [look, setLook] = useState(bot.look);
  const show = (next: Bot["look"]): void => {
    setLook(next);
    void give((c) => c.SetBotLook({ botId: bot.id, look: next, keep: false }));
  };
  return (
    <>
      <div data-testid="bot-look" className="flex items-center gap-8 rounded-card border border-border bg-surface p-5 @max-md/panel:flex-col @max-md/panel:items-start">
        <BotAvatar look={look} className="size-30" />
        <LookPicker look={look} onChange={show} />
      </div>
      <div className="flex gap-2">
        <Button type="button" data-testid="bot-look-keep" size="sm" variant="primary" disabled={busy} onClick={() => void give((c) => c.SetBotLook({ botId: bot.id, look, keep: true }))}>
          <Icon name="check" size="sm" aria-hidden="true" />
          Looks good
        </Button>
        <Button type="button" data-testid="bot-look-another" size="sm" variant="chip" disabled={busy} onClick={() => show(anotherLook(look))}>
          <Icon name="reload" size="sm" aria-hidden="true" />
          Another one
        </Button>
      </div>
      {why}
    </>
  );
}

const SEES: Readonly<Record<BotWish["kind"], string>> = { issue: "new issues", "pull-request": "pull requests", time: "the repository" };
function Connect({ bot }: { readonly bot: Bot }) {
  const { busy, give, why } = useAnswer();
  const sources = useEventSources(bot.projectId, true, true);
  const check = (): void => void give((c) => c.CheckBotGithub({ botId: bot.id }));
  const checkNow = useRef(check);
  checkNow.current = check;
  // Connected meanwhile, here or in a terminal: it goes on by itself.
  const there = sources !== null && sources.repo !== null;
  useEffect(() => {
    if (there) checkNow.current();
  }, [there]);
  const problem = sources?.repoProblem ?? null;
  const place = sources?.place;
  const none = sources !== null && !there && problem === null;
  const name = place?.name ?? "GitHub";
  return (
    <>
      <Said>{none ? "One thing before I start. This project has no repository online, so there is nothing for me to watch." : `One thing before I start. I cannot see ${SEES[bot.setup.wishes.find((w) => w.kind !== "time")?.kind ?? "issue"]} until ${name} is connected.`}</Said>
      <div data-testid="bot-connect" className="flex min-h-15 items-center gap-3.5 rounded-card border border-border bg-surface px-3.5 py-2.5">
        {place === undefined ? <StartMark kind="issue" /> : <ForgeTile kind={place.kind} name={place.name} className="size-8" />}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-md font-medium text-text">{name}</span>
          <span className="text-ui-base text-text-muted">{there ? "Connected" : problem === "access" ? "Its owner has to let the GitHub CLI in" : none ? "No repository yet" : place === undefined ? "Not connected. Run gh auth login in a terminal" : "Not connected"}</span>
        </span>
        {problem === "access" ? (
          <Button type="button" variant="primary" size="row" className="px-3" onClick={() => openWeb(GITHUB_ACCESS_URL)}>
            Give access
          </Button>
        ) : none ? (
          <Button type="button" variant="chip" size="row" className="px-3" disabled={busy} onClick={check}>
            Look again
          </Button>
        ) : there ? (
          <Button type="button" variant="chip" size="row" className="px-3" disabled={busy} onClick={check}>
            Look again
          </Button>
        ) : place === undefined ? (
          <CopyButton label="Copy command" text="gh auth login" />
        ) : (
          <ConnectForgeButton place={place} variant="primary" size="row" className="px-3" onConnected={check} />
        )}
      </div>
      {why}
    </>
  );
}

function Right({ bot }: { readonly bot: Bot }) {
  const { busy, give, why } = useAnswer();
  return (
    <>
      <Asked>Is this right?</Asked>
      <div className="flex gap-2">
        <Button type="button" data-testid="bot-start" size="sm" variant="primary" disabled={busy} onClick={() => void give((c) => c.StartBot({ botId: bot.id }))}>
          <Icon name="play" size="sm" weight="fill" aria-hidden="true" />
          Start working
        </Button>
        <Button type="button" data-testid="bot-change" size="sm" variant="chip" disabled={busy} onClick={focusActiveComposer}>
          Change something
        </Button>
      </div>
      {why}
    </>
  );
}

function Backlog({ bot }: { readonly bot: Bot }) {
  const { busy, give, why } = useAnswer();
  const n = bot.setup.backlog;
  const answer = (sort: boolean) => void give((c) => c.AnswerBotBacklog({ botId: bot.id, sort }));
  return (
    <>
      <Said>{n === 1 ? "There is 1 open issue already. Should I sort it too?" : `There are ${n} open issues already. Should I sort them too?`}</Said>
      <div className="flex gap-2">
        <Button type="button" data-testid="bot-backlog-sort" size="sm" variant="primary" disabled={busy} onClick={() => answer(true)}>
          <Icon name="play" size="sm" weight="fill" aria-hidden="true" />
          {n === 1 ? "Sort it" : `Sort the ${n} issues`}
        </Button>
        <Button type="button" data-testid="bot-backlog-leave" size="sm" variant="chip" disabled={busy} onClick={() => answer(false)}>
          Only new ones
        </Button>
      </div>
      {why}
    </>
  );
}

function Problem({ bot }: { readonly bot: Bot }) {
  const { busy, give, why } = useAnswer();
  return (
    <>
      <div data-testid="bot-problem" className="flex min-h-14 items-center gap-3.5 rounded-card border border-border bg-surface px-3.5 py-2.5">
        <Icon name="warning" size="md" weight="fill" className="shrink-0 text-status-waiting" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-md font-medium text-text">I could not go on</span>
          <span className="text-ui-base text-text-muted [overflow-wrap:anywhere]">{bot.setup.problem}</span>
        </span>
        <Button type="button" data-testid="bot-again" variant="primary" size="row" className="px-3" disabled={busy} onClick={() => void give((c) => c.TellBot({ botId: bot.id, text: "" }))}>
          Try again
        </Button>
      </div>
      {why}
    </>
  );
}

const AFTER_NAME: ReadonlySet<BotSetup["step"]> = new Set(["look", "connect", "trying", "tried", "hello", "done"]);
const SAID_MAX = 200;
/** The plan's own last sentence, in the owner's language; a long one gives way to ours. */
const planWords = (turn: TurnView): string => {
  const last = turn.parts.findLast((p) => p.kind === "text" && p.text.trim() !== "");
  const text = last?.kind === "text" ? last.text.trim() : "";
  return text === "" || text.length > SAID_MAX || text.includes("\n") ? "Got it. This is how I will work." : text;
};

/** In place of the body of a turn that worked out the job. */
export function BotPlanTurn({ bot, turn, last }: { readonly bot: Bot; readonly turn: TurnView; readonly last: boolean }) {
  const failed = turn.state === "failed" || turn.state === "interrupted";
  if (turn.state === "running" || (last && bot.setup.step === "reading" && bot.setup.problem === null)) return <Working bot={bot}>Working out the job</Working>;
  return failed ? null : <Said>{planWords(turn)}</Said>;
}

/** What follows a turn while the bot is set up, and stays of it afterwards. */
export function BotAfterTurn({ bot, turn, place }: { readonly bot: Bot; readonly turn: TurnView; readonly place: SetupPlace }) {
  const { step, problem } = bot.setup;
  if (turn.state === "running") return null;
  const out: ReactNode[] = [];
  const named = bot.name !== "" && AFTER_NAME.has(step);
  if (place.met && turn.state === "completed" && step !== "reading") {
    out.push(<Plan key="plan" bot={bot} open={step === "name" || step === "look"} />);
    if (step === "name") out.push(<Names key="names" bot={bot} />);
    if (named) {
      out.push(<Bubble key="name">{bot.name}</Bubble>);
      out.push(<Said key="named">{step === "look" ? `${bot.name} it is. This is how I look. Want to change it?` : `${bot.name} it is.`}</Said>);
    }
    if (step === "look") out.push(<Look key="look" bot={bot} />);
    if (named && step !== "look") out.push(<Bubble key="kept">Looks good</Bubble>);
  }
  if (place.last) {
    if (step === "connect") out.push(<Connect key="connect" bot={bot} />);
    else if (problem !== null && (step === "reading" || step === "trying")) out.push(<Problem key="problem" bot={bot} />);
    else if (step === "trying" && turn.cause?.kind !== "try") out.push(<Working key="trying" bot={bot}>Trying it out</Working>);
  }
  if (place.lastTry && turn.state === "completed") {
    if (step === "tried") out.push(<Right key="right" bot={bot} />);
    if (step === "hello" || step === "done") {
      out.push(<Bubble key="start">Start working</Bubble>);
      out.push(<Said key="on">{bot.setup.wishes.some((w) => w.kind === "issue") ? "I am on. I will tell you here when an issue matters." : "I am on. I will tell you here when something matters."}</Said>);
    }
    if (step === "hello") out.push(<Backlog key="backlog" bot={bot} />);
  }
  return out.length === 0 ? null : (
    <div data-testid="bot-setup" data-step={step} className="flex w-full flex-col gap-4">
      {out}
    </div>
  );
}

/** What its message box says and does in the steps that take words. */
export const botComposer = (bot: Bot): { readonly placeholder: string; readonly talkOnly?: boolean; readonly onWords?: (words: string) => Promise<boolean> } => {
  const say = (f: Change) => async (): Promise<boolean> => {
    const why = await changeBot(f);
    if (why !== null) pushNoticeToast(why);
    return why === null;
  };
  switch (bot.setup.step) {
    case "name":
      return { placeholder: "Or type a name", onWords: (words) => say((c) => c.NameBot({ botId: bot.id, name: words }))() };
    case "tried":
      return { placeholder: "Or tell me what to do differently", onWords: (words) => say((c) => c.TellBot({ botId: bot.id, text: words }))() };
    default:
      return { placeholder: `Message ${bot.name === "" ? "New bot" : bot.name}`, talkOnly: bot.owner !== undefined };
  }
};
