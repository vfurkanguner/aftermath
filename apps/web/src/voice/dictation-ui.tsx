import { useState } from "react";
import { ChevronDownIcon, MicIcon, SquareIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { COUNTDOWN_MS } from "./auto-send";
import {
  dictationAvailable,
  dismissDictationError,
  type DictationView,
  escapeDictation,
  stopDictation,
  toggleDictation,
  useDictation,
} from "./dictation";
import { languageName, languageNames, useEngineLocales } from "./dictation-locales";
import { setDictationPrefs, useDictationPrefs } from "./dictation-prefs";
import { formatHotkey, parseHotkey } from "./hotkey";
import { transcriptSeparator } from "./transcript";

/** The dictation key as shown (`⌥Space`), or `null` when it is off. */
const useHotkeyLabel = (): string | null => {
  const { hotkey } = useDictationPrefs();
  const parsed = hotkey === null ? null : parseHotkey(hotkey);
  return parsed === null ? null : formatHotkey(parsed);
};

/** Language names without their region ("Turkish"); one formatter, as the mic re-renders often. */
let englishNames: Intl.DisplayNames | null = null;

/** The language a dictation starts in, by name ("Turkish"): the chosen one, else the system's. */
const useLanguageLabel = (): string => {
  const { locale } = useDictationPrefs();
  const tag = locale === "" ? navigator.language : locale;
  try {
    englishNames ??= new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" });
    return englishNames.of(tag.split("-")[0] ?? tag) ?? tag;
  } catch {
    return tag;
  }
};

/** Radix's radio group takes no empty value: the system's language is this. */
const SYSTEM_LANGUAGE = "system";

/**
 * The chevron beside the mic: the language the next dictation listens for (Settings › Dictation's
 * choice, the same preference). The recogniser's list is asked only when the menu opens.
 */
function DictationLanguageMenu({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const { locale } = useDictationPrefs();
  const engine = useEngineLocales(open);
  const systemName = languageName(navigator.language);
  // A saved choice the recogniser no longer lists stays visible (and checked) rather than vanishing.
  const locales = locale === "" || engine.locales.includes(locale) ? engine.locales : [locale, ...engine.locales];
  const names = languageNames(locales);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="dictation-language"
              aria-label="Dictation language"
              disabled={disabled}
              className="-ml-1 w-4 shrink-0 text-text-muted hover:text-text"
            >
              <ChevronDownIcon className="size-3" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">Dictation language</TooltipContent>
      </Tooltip>
      <DropdownMenuContent side="top" align="end" className="max-h-80 w-80 overflow-y-auto" data-testid="dictation-language-menu">
        <DropdownMenuLabel>Dictation language</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={locale === "" ? SYSTEM_LANGUAGE : locale}
          onValueChange={(v) => setDictationPrefs({ locale: v === SYSTEM_LANGUAGE ? "" : v })}
        >
          <DropdownMenuRadioItem value={SYSTEM_LANGUAGE} data-testid="dictation-language-system">
            <span className="truncate">System language · {systemName}</span>
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {locales.map((tag) => (
            <DropdownMenuRadioItem key={tag} value={tag} data-testid={`dictation-language-${tag}`}>
              <span className="truncate" lang={tag}>
                {names.get(tag) ?? tag}
              </span>
              {engine.installed.has(tag) ? <span className="ml-auto pl-2 text-[11px] text-text-muted">installed</span> : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The composer's mic button: starts a dictation into this composer, or stops the one running. The
 * chevron beside it picks the language.
 */
export function DictationButton({ panelId, disabled }: { panelId: string | null; disabled?: boolean }) {
  const view = useDictation();
  const key = useHotkeyLabel();
  const language = useLanguageLabel();
  const mine = view.phase !== "idle" && view.purpose === "dictate" && view.panelId === panelId;
  const busyElsewhere = view.phase !== "idle" && !mine;
  const label = mine ? "Stop dictation" : "Dictate";
  // No recogniser here (a browser, a host's window): no button.
  if (!dictationAvailable()) return null;
  return (
    <div className="flex shrink-0 items-center">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="dictation-button"
            data-state={mine ? view.phase : "idle"}
            aria-label={label}
            aria-pressed={mine}
            disabled={disabled === true || panelId === null || busyElsewhere || view.phase === "finishing"}
            className={cn("shrink-0", mine && "text-danger")}
            onClick={() => panelId !== null && toggleDictation(panelId)}
          >
            {mine ? <SquareIcon className="size-3.5 fill-current" /> : <MicIcon className="size-4" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">
          {mine
            ? "Stop and insert the text"
            : key === null
              ? `Dictate in ${language}`
              : `Dictate in ${language} (hold ${key}, or tap to start and stop)`}
        </TooltipContent>
      </Tooltip>
      {/* A running dictation keeps its language: the choice is for the next one. */}
      <DictationLanguageMenu disabled={mine} />
    </div>
  );
}

/** Five bars that follow the microphone's level: low and still in silence. */
const BARS = [
  { id: "b1", weight: 0.55 },
  { id: "b2", weight: 0.8 },
  { id: "b3", weight: 1 },
  { id: "b4", weight: 0.8 },
  { id: "b5", weight: 0.55 },
] as const;
/** Below this the room is quiet: the bars rest. */
const QUIET_LEVEL = 0.3;

function LevelMeter({ level, active }: { level: number; active: boolean }) {
  // Speech shows from the quiet line up, so a silent room doesn't twitch.
  const voice = active ? Math.max(0, (level - QUIET_LEVEL) / (1 - QUIET_LEVEL)) : 0;
  return (
    <span aria-hidden="true" data-testid="dictation-meter" className="flex h-4 w-[23px] shrink-0 items-center gap-[2px]">
      {BARS.map((bar) => (
        <span
          key={bar.id}
          className={cn(
            "w-[3px] rounded-full transition-[height,background-color] duration-100 motion-reduce:transition-none",
            active ? "bg-danger" : "bg-text-muted/50",
          )}
          style={{ height: `${Math.round(18 + 82 * Math.min(1, voice * bar.weight * 1.6))}%` }}
        />
      ))}
    </span>
  );
}

/** A key as a small chip ("⌥Space", "Esc"). */
function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "rounded-[4px] border border-current/20 px-1 font-sans text-[10px] leading-4 font-normal opacity-70",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/** The countdown before an auto-send, as a ring that empties: full at its start, gone at the send. */
function CountdownRing({ remainingMs }: { remainingMs: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const left = Math.max(0, Math.min(1, remainingMs / COUNTDOWN_MS));
  return (
    <svg aria-hidden="true" data-testid="dictation-countdown" viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90">
      <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - left)}
        className="transition-[stroke-dashoffset] duration-100 ease-linear motion-reduce:transition-none"
      />
    </svg>
  );
}

/** The send phrase to suggest, in the dictation's language. */
const sendPhraseFor = (locale: string): string => (locale.toLowerCase().startsWith("tr") ? "gönder" : "send");

/** What the panel says it is doing. */
const statusOf = (view: DictationView): string => {
  switch (view.phase) {
    case "idle":
    case "starting":
      return "Preparing";
    case "downloading":
      return "Downloading model";
    case "finishing":
      return view.sending ? "Sending…" : "Inserting…";
    case "listening":
      if (view.countdown !== null) return `Sending in ${Math.max(1, Math.ceil(view.countdown.remainingMs / 1000))}…`;
      return view.willSend ? "Will send" : "Listening";
  }
};

/** Keeps the composer's focus (and caret) where it was when a panel button is clicked. */
const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault();

/**
 * Above the composer while a dictation of it runs: the microphone's level and what it is doing,
 * the live text (settled words plain, unsure ones muted), and its actions: insert, send, cancel
 * (a send on its way: don't send). A failure shows here too.
 */
export function DictationStrip({ panelId }: { panelId: string | null }) {
  const view = useDictation();
  const key = useHotkeyLabel();
  const mine = panelId !== null && view.purpose === "dictate" && view.panelId === panelId && view.phase !== "idle";
  const error =
    view.error !== null && view.error.purpose === "dictate" && view.error.panelId === panelId ? view.error.message : null;
  if (!mine && error === null) return null;
  if (!mine && error !== null) {
    return (
      <div
        role="alert"
        data-testid="dictation-error"
        className="absolute inset-x-0 bottom-full z-10 mb-2 flex items-start gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2 text-[13px] text-text shadow-lg"
      >
        <MicIcon className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden="true" />
        <span className="flex-1">{error}</span>
        <button
          type="button"
          aria-label="Dismiss"
          className="rounded-sm text-text-muted hover:text-text focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          onClick={dismissDictationError}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
    );
  }
  const phase = view.phase === "idle" ? "starting" : view.phase;
  const finishing = phase === "finishing";
  const listening = phase === "listening";
  const sendPending = view.countdown !== null || view.willSend;
  const phrase = sendPhraseFor(view.locale);
  const language = (view.locale.split(/[-_]/)[0] ?? "").toUpperCase();
  const insertKey = view.mode === "hold" && key !== null ? `release ${key}` : key;
  const hasText = view.settled !== "" || view.volatile !== "";
  return (
    <div
      data-testid="dictation-strip"
      data-phase={phase}
      data-send={view.countdown !== null ? "countdown" : view.willSend ? "phrase" : finishing && view.sending ? "sending" : "none"}
      className="absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2.5 shadow-lg"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <LevelMeter level={view.level} active={listening} />
          <span
            role="status"
            aria-live="polite"
            data-testid="dictation-status"
            className={cn(
              "truncate text-[12px] font-medium tabular-nums transition-colors duration-150 motion-reduce:transition-none",
              sendPending ? "text-text" : "text-text-muted",
            )}
          >
            {statusOf(view)}
          </span>
          {language !== "" ? (
            <span
              data-testid="dictation-locale-chip"
              title={view.locale}
              className="rounded-[4px] border border-border px-1 text-[10px] leading-4 text-text-muted"
            >
              {language}
            </span>
          ) : null}
        </div>
        {finishing ? null : (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="dictation-cancel"
              className="text-text-muted hover:text-text"
              onMouseDown={keepFocus}
              onClick={escapeDictation}
            >
              {sendPending ? "Don't send" : "Cancel"}
              <Kbd>Esc</Kbd>
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="dictation-insert"
                  className="text-text"
                  onMouseDown={keepFocus}
                  onClick={() => stopDictation()}
                >
                  Insert
                  {insertKey !== null ? <Kbd>{insertKey}</Kbd> : null}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">Stop and put the text in the composer, unsent</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={sendPending ? "default" : "secondary"}
                  size="xs"
                  data-testid="dictation-send"
                  onMouseDown={keepFocus}
                  onClick={() => stopDictation({ send: true })}
                >
                  {view.countdown !== null ? <CountdownRing remainingMs={view.countdown.remainingMs} /> : null}
                  Send
                  <Kbd>⏎</Kbd>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{`Stop, insert and send (⏎, or end with “${phrase}”)`}</TooltipContent>
            </Tooltip>
          </div>
        )}
      </div>
      {hasText ? (
        <p
          data-testid="dictation-live"
          className="max-h-40 overflow-y-auto text-[13px] leading-5 break-words whitespace-pre-wrap text-text"
        >
          {view.settled}
          {view.settled !== "" && view.volatile !== "" ? transcriptSeparator(view.settled, view.volatile) : null}
          <span className="text-text-muted">{view.volatile}</span>
        </p>
      ) : listening ? (
        <p className="text-[13px] leading-5 text-text-muted">{`Speak now. End with “${phrase}” to send it.`}</p>
      ) : null}
    </div>
  );
}
