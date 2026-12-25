import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useInputMirror } from "@/chat/tag-highlight";
import { openSettingsTab } from "@/settings/settings-store";
import { DEFAULT_AUTO_SEND_MS } from "./auto-send";
import {
  blockedPermission,
  dictationAvailable,
  dismissDictationError,
  type DictationView,
  escapeDictation,
  getDictationView,
  openPrivacySettings,
  stopDictation,
  subscribeDictation,
  toggleDictation,
  useDictation,
} from "./dictation";
import { languageName, languageNames, useEngineLocales } from "./dictation-locales";
import { useWhisperActive } from "./whisper";
import { setDictationPrefs, useDictationPrefs } from "./dictation-prefs";
import { formatHotkey, parseHotkey } from "./hotkey";
import { microphoneName } from "./microphone-name";
import { microphones } from "./recorder";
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
  const whisper = useWhisperActive();
  // Whisper tells the language from the speech.
  if (whisper && locale === "") return "any language you speak";
  const tag = locale === "" ? navigator.language : locale;
  try {
    englishNames ??= new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" });
    return englishNames.of(tag.split("-")[0] ?? tag) ?? tag;
  } catch {
    return tag;
  }
};

/** Radix's radio group takes no empty value: the system's own choice is this. */
const SYSTEM = "system";
/** How many languages the menu itself lists; the rest wait under "More languages". */
const MAIN_LANGUAGES = 4;

/** Dictation-menu.dc.html: the language, the microphone, and whether a silence sends. */
function DictationMenu({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const { locale, microphone, autoSendMs } = useDictationPrefs();
  const whisper = useWhisperActive();
  // Asked only while the menu is open.
  const engine = useEngineLocales(open);
  const [mics, setMics] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void microphones().then((found) => live && setMics([...new Set(found.map((m) => m.label))]));
    return () => {
      live = false;
    };
  }, [open]);
  // A saved choice the recogniser no longer lists stays visible (and checked) rather than vanishing.
  const locales = locale === "" || engine.locales.includes(locale) ? engine.locales : [locale, ...engine.locales];
  const names = languageNames(locales);
  const systemTag = locales.find((l) => l === navigator.language) ?? locales.find((l) => l.split("-")[0] === navigator.language.split("-")[0]);
  const current = locale === "" ? systemTag : locale;
  const main = [...new Set([...(current === undefined ? [] : [current]), ...locales.filter((l) => engine.installed.has(l))])].slice(0, MAIN_LANGUAGES);
  const more = locales.filter((l) => !main.includes(l));
  const pickLanguage = (v: string): boolean => setDictationPrefs({ locale: v === SYSTEM ? "" : v });
  const autoSend = autoSendMs !== null;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="dictation-options"
          aria-label="Dictation options"
          title="Dictation options"
          disabled={disabled}
          className="am-dictation-options inline-flex h-7 shrink-0 items-center justify-center rounded-md text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 data-[state=open]:bg-s3-fill data-[state=open]:text-text @max-[360px]/panel:hidden"
        >
          <Icon name="chevronDown" className="size-3" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-70" data-testid="dictation-menu">
        <DropdownMenuLabel>Language</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={(whisper ? locale : current) ?? ""} onValueChange={pickLanguage}>
          {main.map((tag) => (
            <DropdownMenuRadioItem key={tag} value={tag} data-testid={`dictation-language-${tag}`}>
              <span className="truncate" lang={tag}>
                {names.get(tag) ?? tag}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="dictation-more-languages">More languages</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto">
            <DropdownMenuRadioGroup value={locale === "" ? SYSTEM : locale} onValueChange={pickLanguage}>
              <DropdownMenuRadioItem value={SYSTEM} data-testid="dictation-language-system">
                <span className="truncate">{whisper ? "Automatic, from what you say" : `Same as your Mac · ${languageName(navigator.language)}`}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuSeparator />
              {more.map((tag) => (
                <DropdownMenuRadioItem key={tag} value={tag} data-testid={`dictation-language-${tag}`}>
                  <span className="truncate" lang={tag}>
                    {names.get(tag) ?? tag}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="dictation-microphone" meta={microphone === "" ? "Same as your Mac" : microphoneName(microphone)}>
            Microphone
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={microphone === "" ? SYSTEM : microphone}
              onValueChange={(v) => setDictationPrefs({ microphone: v === SYSTEM ? "" : v })}
            >
              <DropdownMenuRadioItem value={SYSTEM}>Same as your Mac</DropdownMenuRadioItem>
              {[...new Set([...(microphone === "" ? [] : [microphone]), ...mics])].map((label) => (
                <DropdownMenuRadioItem key={label} value={label} data-testid="dictation-microphone-choice">
                  <span className="truncate">{microphoneName(label)}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem
          role="menuitemcheckbox"
          aria-checked={autoSend}
          data-testid="dictation-send-when-quiet"
          // The menu stays: a switch is looked at after it is flipped.
          onSelect={(e) => {
            e.preventDefault();
            setDictationPrefs({ autoSendMs: autoSend ? null : DEFAULT_AUTO_SEND_MS });
          }}
        >
          <span className="flex-1">Send when I stop talking</span>
          <Switch size="sm" checked={autoSend} aria-hidden="true" tabIndex={-1} className="pointer-events-none" />
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="dictation-settings" onSelect={() => openSettingsTab("voice")}>
          Voice settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The composer's mic button: starts a dictation into this composer, or stops the one running. The
 * chevron beside it holds the choices for the next one.
 */
export const DictationButton = memo(function DictationButton({ panelId, disabled }: { panelId: string | null; disabled?: boolean }) {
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
            className="shrink-0"
            onClick={() => panelId !== null && toggleDictation(panelId)}
          >
            <Icon name="mic" />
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
      {/* A running dictation keeps its language and microphone: the choices are for the next one. */}
      <DictationMenu disabled={disabled === true || view.phase !== "idle"} />
    </div>
  );
});

/** Below this the room is quiet: the wave rests as dots. */
const QUIET_LEVEL = 0.3;
/** A bar and the gap after it, in CSS px; a new bar this often. */
const BAR = 2;
const BAR_STEP = 4;
const BAR_MS = 70;
const WAVE_HEIGHT = 32;
const BAR_REST = 3;
const BAR_MAX = 24;

/** The level as speech shows it: nothing from a quiet room, 1 at full voice. */
const voiceOf = (level: number): number => Math.max(0, Math.min(1, (level - QUIET_LEVEL) / (1 - QUIET_LEVEL)));

/**
 * The last seconds of the voice, newest at the right. A canvas: a bar comes fourteen times a second,
 * and the composer beside it must not render for each.
 */
function Wave({ quiet }: { quiet: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d") ?? null;
    if (canvas === null || ctx === null) return;
    const bars: number[] = [];
    const draw = (): void => {
      const width = canvas.clientWidth;
      const scale = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * scale)) {
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(WAVE_HEIGHT * scale);
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, width, WAVE_HEIGHT);
      ctx.fillStyle = getComputedStyle(canvas).color;
      const count = Math.ceil(width / BAR_STEP);
      if (bars.length > count) bars.splice(0, bars.length - count);
      for (let i = 0; i < count; i += 1) {
        const voice = bars[bars.length - 1 - i] ?? 0;
        const height = BAR_REST + Math.round(voice * (BAR_MAX - BAR_REST));
        ctx.globalAlpha = voice === 0 ? 0.35 : 0.9;
        ctx.beginPath();
        ctx.roundRect(width - BAR - i * BAR_STEP, (WAVE_HEIGHT - height) / 2, BAR, height, 1);
        ctx.fill();
      }
    };
    draw();
    const timer = setInterval(() => {
      const view = getDictationView();
      bars.push(view.phase === "listening" ? voiceOf(view.level) : 0);
      draw();
    }, BAR_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      data-testid="dictation-wave"
      className={cn("am-dictation-wave mr-1 h-8 w-full min-w-0 flex-1 text-text", quiet && "opacity-60")}
    />
  );
}

/** Seconds since `at`, as "0:08"; "" before it began. */
function useClock(at: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [at]);
  if (at === null) return "";
  const s = Math.max(0, Math.floor((now - at) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** What the panel says it is doing. */
const statusOf = (view: DictationView): string => {
  switch (view.phase) {
    case "idle":
    case "starting":
      return "Getting ready";
    case "downloading":
      return "Getting this language ready";
    case "finishing":
      return view.sending ? "Sending" : "Finishing";
    case "listening":
      if (view.countdown !== null) return `Sending in ${Math.max(1, Math.ceil(view.countdown.remainingMs / 1000))}s`;
      return "Listening";
  }
};

/** Keeps the composer's focus (and caret) where it was when a panel button is clicked. */
const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault();

/** A header button with its key beside the word. */
function TrayButton({ hint, filled, children, ...props }: { hint?: string | null; filled?: boolean } & React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      onMouseDown={keepFocus}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-ui-sm font-medium whitespace-nowrap text-text outline-none hover:bg-s3-fill-2 focus-visible:ring-3 focus-visible:ring-ring/50",
        filled === true && "bg-s3-fill-2",
      )}
      {...props}
    >
      {children}
      {hint === null || hint === undefined ? null : <span className="font-normal text-text-muted @max-[440px]/panel:hidden">{hint}</span>}
    </button>
  );
}

/** What the dictation in view of this composer asks of its tray. */
export type DictationTray =
  | { readonly kind: "listening"; readonly left: number | null }
  | { readonly kind: "error"; readonly message: string };

const trayKey = (panelId: string | null): string => {
  const v = getDictationView();
  if (panelId === null) return "";
  if (v.phase !== "idle" && v.purpose === "dictate" && v.panelId === panelId) return `on:${v.countdown?.remainingMs ?? ""}`;
  return v.error !== null && v.error.purpose === "dictate" && v.error.panelId === panelId ? `error:${v.error.message}` : "";
};

/** The tray this composer wears for dictation, or `null`. `countdownMs` is the countdown's length. */
export const useDictationTray = (panelId: string | null, countdownMs: number): DictationTray | null => {
  const key = useSyncExternalStore(subscribeDictation, () => trayKey(panelId));
  if (key === "") return null;
  if (key.startsWith("error:")) return { kind: "error", message: key.slice("error:".length) };
  const remaining = key.slice("on:".length);
  return { kind: "listening", left: remaining === "" ? null : Number(remaining) / countdownMs };
};

/**
 * The tray's header while a dictation of this composer runs (Dictation-panel.dc.html): that it
 * listens and for how long, the voice as a wave, and Cancel and Done. During the auto-send
 * countdown one button is left: Keep editing. Enter sends at any time.
 */
export function DictationHeader({ aside }: { aside?: ReactNode }) {
  const view = useDictation();
  const key = useHotkeyLabel();
  const clock = useClock(view.phase === "listening" ? view.startedAt : null);
  const phase = view.phase === "idle" ? "starting" : view.phase;
  const finishing = phase === "finishing";
  const counting = view.countdown !== null;
  return (
    <section
      aria-label="Dictation"
      data-testid="dictation-panel"
      data-phase={phase}
      data-send={counting ? "countdown" : finishing && view.sending ? "sending" : "none"}
      className="flex h-13 items-center gap-3 pr-1.5 pb-1.5 pl-2.5"
    >
      <span
        aria-hidden="true"
        className={cn("am-orb", (counting || phase !== "listening") && "opacity-65")}
        style={{ "--orb": voiceOf(view.level).toFixed(2) } as CSSProperties}
      >
        <i />
        <i />
        <i />
      </span>
      <span className="flex shrink-0 gap-1.5 text-ui-base whitespace-nowrap text-text tabular-nums">
        <span role="status" aria-live="polite" data-testid="dictation-status">
          {statusOf(view)}
        </span>
        {counting || clock === "" ? null : <span className="text-text-muted">{clock}</span>}
      </span>
      <Wave quiet={counting || phase !== "listening"} />
      <div className="flex shrink-0 items-center gap-0.5">
        {counting ? null : aside}
        {counting ? (
          <TrayButton data-testid="dictation-cancel" filled hint="Esc" onClick={escapeDictation}>
            Keep editing
          </TrayButton>
        ) : finishing ? null : (
          <>
            <TrayButton data-testid="dictation-cancel" hint="Esc" onClick={escapeDictation}>
              Cancel
            </TrayButton>
            <TrayButton data-testid="dictation-done" filled hint={key} onClick={() => stopDictation()}>
              Done
            </TrayButton>
          </>
        )}
      </div>
    </section>
  );
}

const PERMISSION_COPY = {
  microphone: "Your microphone is off",
  speech: "Speech recognition is off",
} as const;

/** Why the dictation didn't happen, in the tray's header (Dictation-blocked.dc.html). */
export function DictationErrorHeader({ message }: { message: string }) {
  const blocked = blockedPermission(message);
  return (
    <div role="alert" data-testid="dictation-error" className="flex min-h-14.5 items-center gap-3 pt-0.5 pr-1 pb-2 pl-2">
      <span aria-hidden="true" className="am-mic-tile inline-flex size-8 shrink-0 items-center justify-center rounded-lg">
        <Icon name="micOff" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-ui-md font-medium text-warn">{blocked === null ? "Can't dictate right now" : PERMISSION_COPY[blocked]}</div>
        <div className="text-ui-base text-text">{blocked === null ? message : "To dictate, allow Aftermath in System Settings"}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {blocked === null ? null : (
          <Button type="button" size="sm" data-testid="dictation-open-settings" onClick={() => openPrivacySettings(blocked)}>
            Open System Settings
          </Button>
        )}
        <button
          type="button"
          aria-label="Dismiss"
          title="Dismiss"
          className="inline-flex size-7 items-center justify-center rounded-md text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
          onClick={dismissDictationError}
        >
          <Icon name="close" size="sm" />
        </button>
      </div>
    </div>
  );
}

/** The words of the dictation into `panelId` so far: settled, and still unsure; `null` when none runs there. */
export const useLiveWords = (panelId: string | null): { readonly settled: string; readonly unsure: string } | null => {
  const mine = (): DictationView | null => {
    const v = getDictationView();
    return panelId !== null && v.purpose === "dictate" && v.panelId === panelId && v.phase !== "idle" ? v : null;
  };
  const settled = useSyncExternalStore(subscribeDictation, () => mine()?.settled ?? null);
  const volatile = useSyncExternalStore(subscribeDictation, () => mine()?.volatile ?? "");
  if (settled === null) return null;
  return { settled, unsure: settled !== "" && volatile !== "" ? `${transcriptSeparator(settled, volatile)}${volatile}` : volatile };
};

/**
 * What is being said, painted over the input where it will land: settled words plain, unsure ones
 * muted, the caret after them. The input holds the same text, transparent, so it grows and wraps
 * the same; it takes the words themselves when the dictation ends.
 */
export function LiveWords({
  before,
  settled,
  unsure,
  after,
  getInput,
}: {
  before: string;
  settled: string;
  unsure: string;
  after: string;
  getInput: () => HTMLTextAreaElement | null;
}) {
  // Long dictations: the words being said stay in view.
  useLayoutEffect(() => {
    const input = getInput();
    if (input !== null && after === "") input.scrollTop = input.scrollHeight;
  });
  const mirror = useInputMirror(getInput, true);
  return (
    <div ref={mirror.ref} aria-hidden="true" style={{ ...mirror.style, color: "var(--text)", zIndex: 2 }}>
      {before}
      <span data-testid="dictation-live">
        {settled}
        <span className="text-text-muted">{unsure}</span>
      </span>
      <span className="am-live-caret" />
      {after}
    </div>
  );
}
