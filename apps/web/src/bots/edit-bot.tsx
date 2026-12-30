import { BOT_JOB_MAX, BOT_MEMORY_TEXT_MAX, BOT_NAME_MAX, BOT_PERSONALITY_MAX, type Bot, type BotUsageDay, botAsksWords } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type EventDraft, draftOf, eventOf } from "@/automations/event-draft";
import { EventPicker, SavedWebhook, useEventSources } from "@/automations/event-picker";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SectionGroup } from "@/components/ui/section";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useProject } from "@/data/store";
import { closeThreadPanels } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { formatTokens } from "@/usage/format";
import { BotAsksRows } from "./bot-asks";
import { BotAvatar } from "./bot-avatar";
import { MacOff } from "./bot-mac-off";
import { shadeOfUse } from "./bot-figures";
import { CanUse } from "./bot-can-use";
import { LookPicker } from "./bot-look";
import { startsWords, usesWords } from "./bot-words";
import { askBot, changeBot, timezone } from "./bots-store";
import { type StartKind, StartMark } from "./start-mark";
import { calendarOf, levelOf } from "./usage-calendar";

/* What its owner changes of a bot, in the column beside its conversation. Each change is kept at once. */

type Page = "edit" | "look" | "personality" | "starts" | "asks" | "use" | "memory" | "off" | "usage";
const TITLES: Readonly<Record<Page, string>> = { edit: "Edit bot", look: "Look", personality: "Personality", starts: "Starts", asks: "Asks first", use: "Can use", memory: "Remembers", off: "When this Mac is off", usage: "Used this month" };

const Why = ({ children }: { readonly children: string | null }) =>
  children === null ? null : (
    <p role="alert" data-testid="bot-edit-error" className="m-0 px-1 text-ui-base text-danger-text">
      {children}
    </p>
  );

/** A field that is kept when it is left; an empty one goes back to what was there. */
const useField = (saved: string, save: (text: string) => Promise<string | null>, mayBeEmpty = false) => {
  const [text, setText] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  useEffect(() => setText(saved), [saved]);
  const keep = async (): Promise<void> => {
    const next = text.trim();
    if (next === saved) return setText(saved);
    if (next === "" && !mayBeEmpty) return setText(saved);
    const why = await save(next);
    if (here.current) setError(why);
    else if (why !== null) pushNoticeToast(why);
  };
  return { text, setText, keep, error };
};

function Words({ bot, field, label, max, rows, hint }: { readonly bot: Bot; readonly field: "job" | "personality"; readonly label: string; readonly max: number; readonly rows: string; readonly hint?: string }) {
  const f = useField(bot[field], (text) => changeBot((c) => c.UpdateBot({ botId: bot.id, [field]: text })), field === "personality");
  return (
    <label className="flex flex-col gap-2">
      <span className={cn("px-0.5 text-ui-base text-text-muted", field === "personality" && "sr-only")}>{label}</span>
      <Textarea data-testid={`bot-edit-${field}`} maxLength={max} value={f.text} onChange={(e) => f.setText(e.target.value)} onBlur={() => void f.keep()} className={cn("field-sizing-content resize-none text-ui-base", rows)} />
      {hint === undefined ? null : <span className="px-0.5 text-ui-base text-text-muted">{hint}</span>}
      <Why>{f.error}</Why>
    </label>
  );
}

function NavRow({ icon, label, value, onOpen }: { readonly icon: IconName; readonly label: string; readonly value: string; readonly onOpen?: () => void }) {
  const inner = (
    <>
      <Icon name={icon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
      <span className="shrink-0 text-ui-base font-medium text-text">{label}</span>
      <span className="min-w-0 flex-1 truncate text-right text-ui-base text-text-muted">{value}</span>
      {onOpen === undefined ? null : <Icon name="chevronRight" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />}
    </>
  );
  const row = "flex h-11 w-full items-center gap-3 px-3.5 text-left";
  return onOpen === undefined ? (
    <div className={row}>{inner}</div>
  ) : (
    <button type="button" data-testid={`bot-edit-${label.split(" ")[0]!.toLowerCase()}`} onClick={onOpen} className={cn(row, "outline-none hover:bg-s3-fill focus-visible:bg-s3-fill")}>
      {inner}
    </button>
  );
}

const useUsage = (botId: string, lastAt: number): ReadonlyArray<BotUsageDay> | null => {
  const [days, setDays] = useState<ReadonlyArray<BotUsageDay> | null>(null);
  useEffect(() => {
    let live = true;
    void askBot((c) => c.ReadBotUsage({ botId, timezone: timezone() })).then((r) => {
      if (live && r.ok) setDays(r.value);
    });
    return () => {
      live = false;
    };
  }, [botId, lastAt]);
  return days;
};

function Main({ bot, runs, go }: { readonly bot: Bot; readonly runs: number | null; readonly go: (page: Page) => void }) {
  const project = useProject(bot.projectId);
  const name = useField(bot.name, (text) => changeBot((c) => c.UpdateBot({ botId: bot.id, name: text })));
  const kept = bot.memory.filter((m) => !m.proposed).length;
  return (
    <>
      <div className="flex items-end gap-4">
        <button type="button" aria-label="Change its look" data-testid="bot-edit-look" onClick={() => go("look")} className="rounded-2xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <BotAvatar look={bot.look} className="size-18" />
        </button>
        <label className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="px-0.5 text-ui-base text-text-muted">Name</span>
          <Input
            data-testid="bot-edit-name"
            maxLength={BOT_NAME_MAX}
            value={name.text}
            onChange={(e) => name.setText(e.target.value)}
            onBlur={() => void name.keep()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className="text-ui-base"
          />
        </label>
      </div>
      <Why>{name.error}</Why>
      <Words bot={bot} field="job" label="Job" max={BOT_JOB_MAX} rows="max-h-48 min-h-14" />
      <SectionGroup>
        <NavRow icon="chatCircle" label="Personality" value={bot.personality.split("\n")[0] ?? ""} onOpen={() => go("personality")} />
        <NavRow icon="auto" label="Starts" value={startsWords(bot.starts)} onOpen={() => go("starts")} />
        <NavRow icon="folder" label="Works in" value={project?.name ?? ""} />
        <NavRow icon="ask" label="Asks first" value={botAsksWords(bot.asks, bot.keys.length > 0)} onOpen={() => go("asks")} />
        <NavRow icon="plugins" label="Can use" value={usesWords(bot)} onOpen={() => go("use")} />
        <NavRow icon="bookmark" label="Remembers" value={kept === 0 ? "Nothing yet" : kept === 1 ? "1 thing" : `${kept} things`} onOpen={() => go("memory")} />
        {isRemoteWindow() ? null : <NavRow icon="cloudMoon" label="Mac is off" value={bot.macOff.works ? "Keeps working" : "Waits"} onOpen={() => go("off")} />}
        <NavRow icon="usage" label="Used this month" value={runs === null ? "" : runs === 1 ? "1 run" : `${runs} runs`} onOpen={() => go("usage")} />
      </SectionGroup>
    </>
  );
}

function Look({ bot }: { readonly bot: Bot }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col items-center gap-6 pt-3">
      <BotAvatar look={bot.look} className="size-30" />
      <LookPicker look={bot.look} onChange={(look) => void changeBot((c) => c.SetBotLook({ botId: bot.id, look, keep: false })).then(setError)} className="items-center" />
      <Why>{error}</Why>
    </div>
  );
}

const ADD: ReadonlyArray<{ readonly kind: StartKind; readonly label: string }> = [
  { kind: "time", label: "At a time" },
  { kind: "issue", label: "A new issue comes in" },
  { kind: "pull-request", label: "A pull request opens" },
  { kind: "slack", label: "Someone writes in Slack" },
  { kind: "webhook", label: "Another app calls it" },
];
const PROBLEM = "Cannot see it right now";
const day = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function AddStart({ bot, kind, onDone }: { readonly bot: Bot; readonly kind: StartKind; readonly onDone: () => void }) {
  const [draft, setDraft] = useState<EventDraft>(() => ({ ...draftOf(undefined), kind: kind === "time" ? null : kind, when: "opened", who: { slack: "everyone", issue: "everyone", "pull-request": "everyone" }, askFirst: false }));
  const [text, setText] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sources = useEventSources(bot.projectId, kind !== "time", kind === "slack" && connecting);
  const change = useCallback((next: Partial<EventDraft>) => setDraft((was) => ({ ...was, ...next })), []);
  // An address made here that no start was made with ends with the form.
  const made = useRef<string | undefined>(undefined);
  made.current = draft.webhook?.hookId;
  const saved = useRef(false);
  useEffect(
    () => () => {
      const hookId = made.current;
      if (hookId !== undefined && !saved.current) void call((c) => c.DropWebhook({ hookId }));
    },
    [],
  );
  const event = kind === "time" ? null : eventOf(draft, sources, undefined);
  const start = kind === "time" ? (text.trim() === "" ? null : { text: text.trim() }) : event === null ? null : { event };
  const add = async (): Promise<void> => {
    if (start === null || busy) return;
    setBusy(true);
    const why = await changeBot((c) => c.AddBotStart({ botId: bot.id, timezone: timezone(), start }));
    setBusy(false);
    setError(why);
    saved.current = why === null;
    if (why === null) onDone();
  };
  return (
    <div data-testid="bot-start-add" className="flex flex-col gap-3">
      {kind === "time" ? (
        <Input
          autoFocus
          data-testid="bot-start-time"
          aria-label="At a time"
          placeholder="Every Monday at 9:00"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void add();
          }}
          className="text-ui-base"
        />
      ) : (
        <EventPicker bot draft={draft} sources={sources} saved={undefined} connecting={connecting} onConnecting={() => setConnecting(true)} onChange={change} />
      )}
      <Why>{error}</Why>
      <div className="flex gap-2">
        <Button type="button" data-testid="bot-start-save" size="sm" variant="primary" disabled={start === null || busy} onClick={() => void add()}>
          Add
        </Button>
        <Button type="button" size="sm" variant="chip" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Starts({ bot }: { readonly bot: Bot }) {
  const [adding, setAdding] = useState<StartKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = useProject(bot.projectId);
  return (
    <>
      {bot.starts.length === 0 ? null : (
        <SectionGroup>
          {bot.starts.map((s) => (
              <div key={s.id} data-testid="bot-start-row" className="flex min-h-14 items-center gap-3 py-2 pr-2 pl-3">
                <StartMark kind={s.event?.kind ?? "time"} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-ui-base font-medium text-text">{s.words}</span>
                  <span className={cn("truncate text-ui-sm", s.problem === null ? "text-text-muted" : "text-status-waiting")}>{s.problem !== null ? PROBLEM : s.event !== null ? (project?.name ?? "") : s.nextRunAt === null ? "" : `Next ${day.format(s.nextRunAt)}`}</span>
                </span>
                {s.event?.kind !== "webhook" ? null : (
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button type="button" variant="quiet" size="icon-compact" aria-label="Address and secret" data-testid="bot-start-address">
                        <Icon name="link" size="sm" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-90 p-3">
                      <SavedWebhook event={s.event} />
                    </PopoverContent>
                  </Popover>
                )}
                <Button type="button" variant="quiet" size="icon-compact" aria-label={`Remove: ${s.words}`} data-testid="bot-start-remove" onClick={() => void changeBot((c) => c.RemoveBotStart({ botId: bot.id, startId: s.id })).then(setError)}>
                  <Icon name="close" size="sm" />
                </Button>
              </div>
            ))}
        </SectionGroup>
      )}
      <Why>{error}</Why>
      <p className="m-0 mt-1 px-1 text-ui-base text-text-muted">{adding === null ? "Add another" : ADD.find((a) => a.kind === adding)!.label}</p>
      {adding !== null ? (
        <AddStart key={adding} bot={bot} kind={adding} onDone={() => setAdding(null)} />
      ) : (
        <SectionGroup>
          {ADD.filter((a) => a.kind !== "issue" || !bot.starts.some((s) => s.event?.kind === "issue")).map((a) => (
            <button key={a.kind} type="button" data-testid={`bot-start-add-${a.kind}`} onClick={() => setAdding(a.kind)} className="flex h-12 w-full items-center gap-3 px-3 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill">
              <StartMark kind={a.kind} />
              <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-text">{a.label}</span>
              <Icon name="add" size="sm" className="text-text-muted" aria-hidden="true" />
            </button>
          ))}
        </SectionGroup>
      )}
    </>
  );
}

const said = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
function Memory({ bot }: { readonly bot: Bot }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const kept = bot.memory.filter((m) => !m.proposed);
  const add = async (): Promise<void> => {
    if (text.trim() === "") return;
    const why = await changeBot((c) => c.AddBotMemory({ botId: bot.id, text: text.trim() }));
    setError(why);
    if (why === null) setText("");
  };
  return (
    <>
      {kept.length === 0 ? null : (
        <SectionGroup>
          {kept.map((m) => (
            <div key={m.id} data-testid="bot-memory" className="flex min-h-12 items-center gap-3 py-2 pr-2 pl-3.5">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-ui-base [overflow-wrap:anywhere] text-text">{m.text}</span>
                <span className="text-ui-sm text-text-muted">{`${m.who}, ${said.format(m.at)}`}</span>
              </span>
              <Button type="button" variant="quiet" size="icon-compact" aria-label={`Forget: ${m.text}`} data-testid="bot-memory-remove" onClick={() => void changeBot((c) => c.RemoveBotMemory({ botId: bot.id, memoryId: m.id })).then(setError)}>
                <Icon name="close" size="sm" />
              </Button>
            </div>
          ))}
        </SectionGroup>
      )}
      <Input
        data-testid="bot-memory-add"
        aria-label="Tell it something to remember"
        placeholder="Tell it something to remember"
        maxLength={BOT_MEMORY_TEXT_MAX}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) void add();
        }}
        className="text-ui-base"
      />
      <Why>{error}</Why>
    </>
  );
}

const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const month = new Intl.DateTimeFormat("en-US", { month: "long" });

function Usage({ bot, days }: { readonly bot: Bot; readonly days: ReadonlyArray<BotUsageDay> | null }) {
  if (days === null) return <Spinner className="mx-auto mt-6 size-4 text-text-muted" />;
  const { cells, before, runs, tokens, today } = calendarOf(days);
  const most = Math.max(0, ...cells.map((c) => c.runs));
  return (
    <>
      <div data-testid="bot-usage" className="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
        <div className="flex items-end gap-2.5">
          <span data-testid="bot-usage-runs" className="text-4xl leading-9 font-bold text-text tabular-nums">
            {runs}
          </span>
          <span className="flex min-w-0 flex-1 flex-col text-ui-base leading-4.5 text-text-muted">
            <span className="text-text">{runs === 1 ? "run" : "runs"}</span>
            {`in ${month.format(new Date(`${today.day}T12:00:00`))}`}
          </span>
          <span aria-hidden="true" className="flex items-center gap-1 text-ui-sm text-text-muted">
            Less
            {[0, 1, 2, 3, 4].map((l) => (
              <span key={l} style={shadeOfUse(bot.look.hue, l)} className="size-2.5 rounded-xs bg-s3-fill-2" />
            ))}
            More
          </span>
        </div>
        <div className="grid grid-cols-7 gap-1">
          {WEEK.map((d) => (
            <span key={d} aria-hidden="true" className="pb-1 text-center text-ui-sm text-text-muted">
              {d}
            </span>
          ))}
          {Array.from({ length: before }, (_, i) => (
            <span key={`b${i}`} />
          ))}
          {cells.map((c) => {
            const level = levelOf(c.runs, most);
            return (
              <span
                key={c.date}
                title={c.later ? undefined : `${c.runs} ${c.runs === 1 ? "run" : "runs"}`}
                aria-label={c.later ? undefined : `${c.date}: ${c.runs} ${c.runs === 1 ? "run" : "runs"}`}
                role={c.later ? undefined : "img"}
                style={c.later ? undefined : shadeOfUse(bot.look.hue, level)}
                className={cn("flex h-6.5 items-center justify-center rounded-md text-ui-sm font-medium tabular-nums", c.later ? "text-text-muted/40" : "bg-s3-fill text-text-muted", c.day === today.day && "outline-2 outline-offset-1 outline-text")}
              >
                {c.date}
              </span>
            );
          })}
        </div>
      </div>
      <SectionGroup>
        <NavRow icon="play" label="Today" value={today.runs === 1 ? "1 run" : `${today.runs} runs`} />
        <NavRow icon="usage" label="Tokens" value={formatTokens(tokens)} />
      </SectionGroup>
    </>
  );
}

export function EditBot({ bot, onClose }: { readonly bot: Bot; readonly onClose: () => void }) {
  const [page, setPage] = useState<Page>("edit");
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const days = useUsage(bot.id, bot.lastAt);
  const runs = days === null ? null : calendarOf(days).runs;
  const remove = async (): Promise<void> => {
    setBusy(true);
    const r = await askBot((c) => c.DeleteBot({ botId: bot.id }));
    setBusy(false);
    setDeleting(false);
    if (r.ok) closeThreadPanels(bot.threadId);
    else setError(r.why);
  };
  const body: Readonly<Record<Page, () => ReactNode>> = {
    edit: () => <Main bot={bot} runs={runs} go={setPage} />,
    look: () => <Look bot={bot} />,
    personality: () => <Words bot={bot} field="personality" label="Personality" max={BOT_PERSONALITY_MAX} rows="max-h-100 min-h-40" hint="How it talks, what it cares about and when it stays quiet." />,
    starts: () => <Starts bot={bot} />,
    asks: () => <BotAsksRows bot={bot} />,
    use: () => <CanUse bot={bot} />,
    memory: () => <Memory bot={bot} />,
    off: () => <MacOff bot={bot} />,
    usage: () => <Usage bot={bot} days={days} />,
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.defaultPrevented || !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    // A field is kept when it is left, and it is gone in a moment.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (page === "edit") onClose();
    else setPage("edit");
  };
  return (
    <aside aria-label={TITLES[page]} data-testid="bot-edit" data-page={page} onKeyDown={onKeyDown} className="absolute inset-y-0 right-0 z-30 flex w-85 max-w-full flex-col border-l border-sidebar-line bg-bg">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-sidebar-line pr-3 pl-4.5">
        {page === "edit" ? null : (
          <Button type="button" variant="quiet" size="icon-compact" aria-label="Back" data-testid="bot-edit-back" className="-ml-1.5" onClick={() => setPage("edit")}>
            <Icon name="arrowLeft" size="sm" />
          </Button>
        )}
        <h2 className="m-0 min-w-0 flex-1 truncate text-ui-md font-semibold text-text">{TITLES[page]}</h2>
        <Button type="button" variant="quiet" size="icon-compact" aria-label="Close" data-testid="bot-edit-close" onClick={onClose}>
          <Icon name="close" size="sm" />
        </Button>
      </header>
      <div key={page} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4.5">
        {body[page]()}
      </div>
      {page !== "edit" ? null : (
        <footer className="flex shrink-0 flex-col gap-2 border-t border-sidebar-line px-4.5 py-3">
          <Why>{error}</Why>
          <div className="flex items-center gap-3">
            <label className="flex flex-1 items-center gap-3 text-ui-base font-medium text-text">
              <Switch data-testid="bot-edit-on" checked={bot.on} onCheckedChange={(on) => void changeBot((c) => c.UpdateBot({ botId: bot.id, on })).then(setError)} />
              {bot.on ? "On" : "Off"}
            </label>
            <Button type="button" variant="quiet" size="row" data-testid="bot-edit-delete" className="px-3 text-danger-text" onClick={() => setDeleting(true)}>
              Delete
            </Button>
          </div>
        </footer>
      )}
      <ConfirmDialog open={deleting} testId="bot-delete" title={`Delete ${bot.name}?`} description="Its conversation and what it remembers go too." confirmLabel="Delete" danger busy={busy} onConfirm={() => void remove()} onCancel={() => setDeleting(false)} />
    </aside>
  );
}
