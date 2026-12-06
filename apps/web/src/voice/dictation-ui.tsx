import { useState } from "react";
import { ChevronDownIcon, MicIcon, SquareIcon, XIcon } from "lucide-react";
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
import { dictationAvailable, dismissDictationError, toggleDictation, useDictation } from "./dictation";
import { languageName, languageNames, useEngineLocales } from "./dictation-locales";
import { setDictationPrefs, useDictationPrefs } from "./dictation-prefs";
import { formatHotkey, parseHotkey } from "./hotkey";
import { transcriptSeparator } from "./transcript";

const PHASE_LABEL = {
  starting: "Starting…",
  listening: "Listening",
  downloading: "Downloading the speech model…",
  finishing: "Finishing…",
} as const;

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

/** Five bars that follow the microphone's level; a static row when motion is reduced. */
const BARS = [
  { id: "b1", weight: 0.55 },
  { id: "b2", weight: 0.8 },
  { id: "b3", weight: 1 },
  { id: "b4", weight: 0.8 },
  { id: "b5", weight: 0.55 },
] as const;

function LevelMeter({ level }: { level: number }) {
  return (
    <span aria-hidden="true" className="flex h-3.5 items-center gap-[2px]">
      {BARS.map((bar) => (
        <span
          key={bar.id}
          className="w-[3px] rounded-full bg-danger transition-[height] duration-75 motion-reduce:transition-none"
          style={{ height: `${Math.round(20 + 80 * Math.min(1, level * bar.weight * 1.4))}%` }}
        />
      ))}
    </span>
  );
}

/**
 * Above the composer while a dictation of it runs: what it is doing, the live text (settled words
 * plain, unsure ones muted), and how to finish or drop it. A failure shows here too.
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
  const phase = view.phase === "idle" ? "listening" : view.phase;
  const finishHint =
    view.mode === "hold" && key !== null ? `Release ${key} to insert` : key !== null ? `${key} or ■ to insert` : "■ to insert";
  return (
    <div
      data-testid="dictation-strip"
      data-phase={phase}
      className="absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-1 rounded-xl border border-border bg-surface-2 px-3 py-2 shadow-lg"
    >
      <div className="flex items-center gap-2 text-[12px] text-text-muted">
        {phase === "listening" ? <LevelMeter level={view.level} /> : <MicIcon className="size-3.5" aria-hidden="true" />}
        <span role="status" aria-live="polite" className="font-medium text-text">
          {PHASE_LABEL[phase]}
        </span>
        <span className="ml-auto truncate">
          {phase === "finishing" ? null : `${finishHint} · Esc to cancel`}
        </span>
      </div>
      {view.settled !== "" || view.volatile !== "" ? (
        <p data-testid="dictation-live" className="max-h-24 overflow-y-auto text-[13px] leading-5 text-text">
          {view.settled}
          {view.settled !== "" && view.volatile !== "" ? transcriptSeparator(view.settled, view.volatile) : null}
          <span className="text-text-muted">{view.volatile}</span>
        </p>
      ) : phase === "listening" ? (
        <p className="text-[13px] leading-5 text-text-muted">Speak now; the text goes into the composer for you to check.</p>
      ) : null}
    </div>
  );
}
