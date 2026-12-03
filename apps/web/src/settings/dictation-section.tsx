import { useEffect, useState, type KeyboardEvent } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { parseWords, sameKey, setDictationPrefs, useDictationPrefs } from "@/voice/dictation-prefs";
import { COMMAND_PHRASES, type CommandId } from "@/voice/commands";
import {
  DEFAULT_COMMAND_HOTKEY,
  DEFAULT_HOTKEY,
  formatHotkey,
  hotkeyFromEvent,
  isUsable,
  parseHotkey,
  serializeHotkey,
} from "@/voice/hotkey";
import { ActionButton, Row, Section } from "./controls";

/** The commands as Settings lists them, with a few of their phrases each. */
const COMMAND_HELP: ReadonlyArray<{ readonly id: CommandId; readonly label: string }> = [
  { id: "send", label: "Send the message" },
  { id: "stop", label: "Stop the turn" },
  { id: "approve", label: "Approve the request" },
  { id: "deny", label: "Deny the request (asks first)" },
  { id: "clear", label: "Clear the message" },
  { id: "new-chat", label: "New chat" },
  { id: "open-board", label: "Board" },
  { id: "open-terminal", label: "Terminal" },
  { id: "open-settings", label: "Settings" },
  { id: "open-usage", label: "Usage" },
  { id: "next-tab", label: "Next / previous tab" },
  { id: "toggle-sidebar", label: "Sidebar" },
  { id: "confirm", label: "Confirm" },
  { id: "cancel", label: "Cancel" },
];

const NOTE =
  "Talk instead of typing: dictated text goes into the composer for you to check, never straight to the agent. Voice commands have their own key. Recognition runs on this Mac; no audio leaves it.";
/** Radix's Select takes no empty value: the system's language is this. */
const SYSTEM = "system";
/** Shown when the recogniser has not said which languages it has (not started yet, or unavailable). */
const COMMON_LOCALES = ["en-US", "en-GB", "tr-TR", "de-DE", "fr-FR", "es-ES", "it-IT", "pt-BR", "ja-JP", "zh-CN"];

const languageName = (tag: string): string => {
  try {
    // "standard": "English (United States)", not "American English", so every region reads alike.
    const name = new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" }).of(tag);
    return name === undefined || name === tag ? tag : `${name} (${tag})`;
  } catch {
    return tag;
  }
};

/** The recogniser's languages and which are installed; asked once, with no microphone prompt. */
const useEngineLocales = (): { locales: readonly string[]; installed: ReadonlySet<string>; note: string | null } => {
  const [state, setState] = useState<{ locales: readonly string[]; installed: ReadonlySet<string>; note: string | null }>({
    locales: COMMON_LOCALES,
    installed: new Set(),
    note: null,
  });
  useEffect(() => {
    const api = window.aftermathShell?.dictation;
    if (api === undefined) {
      setState((s) => ({ ...s, note: "Dictation works in the Aftermath desktop app." }));
      return;
    }
    let live = true;
    void api
      .prepare({ microphone: false })
      .then((r) => {
        if (!live) return;
        if (r.ok && r.locales.length > 0) setState({ locales: r.locales, installed: new Set(r.installed), note: null });
        else if (!r.ok && r.reason === "unsupported-os") setState((s) => ({ ...s, note: "Dictation needs macOS 26 or later." }));
        else if (!r.ok) setState((s) => ({ ...s, note: "On-device speech recognition isn't available right now." }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return state;
};

/** Records the next key combination pressed on it; Esc gives up. */
function HotkeyRecorder({
  testId,
  value,
  other,
  onChange,
}: {
  testId: string;
  value: string | null;
  /** The other voice key, which this one may not be: its name for the refusal. */
  other: { readonly value: string | null; readonly name: string };
  onChange: (next: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const parsed = value === null ? null : parseHotkey(value);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      setRecording(false);
      setRefused(null);
      return;
    }
    const hotkey = hotkeyFromEvent(e.nativeEvent);
    if (hotkey === null) return; // a modifier on its own: wait for the key
    if (!isUsable(hotkey)) {
      setRefused("Hold ⌃ or ⌥ with the key (⌘ alone is the app's), or use an F key.");
      return;
    }
    const next = serializeHotkey(hotkey);
    const otherKey = other.value === null ? null : parseHotkey(other.value);
    if (otherKey !== null && serializeHotkey(otherKey) === next) {
      setRefused(`That is already the ${other.name}.`);
      return;
    }
    setRefused(null);
    setRecording(false);
    onChange(next);
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        data-testid={testId}
        data-recording={recording ? "true" : undefined}
        onClick={() => {
          setRecording((r) => !r);
          setRefused(null);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setRecording(false)}
        className="h-7 min-w-24 shrink-0 rounded-md border border-border bg-surface-2 px-2.5 font-mono text-xs text-text outline-none hover:bg-border focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {recording ? "Press keys…" : parsed === null ? "Off" : formatHotkey(parsed)}
      </button>
      {refused !== null ? (
        <span role="alert" className="text-xs text-danger">
          {refused}
        </span>
      ) : null}
    </div>
  );
}

/** Settings › Dictation: the key, the language, and the words to expect. Kept per profile. */
export function DictationSection() {
  const prefs = useDictationPrefs();
  const engine = useEngineLocales();
  const [wordsText, setWordsText] = useState(prefs.words.join("\n"));
  useEffect(() => setWordsText(prefs.words.join("\n")), [prefs.words]);
  const locales = prefs.locale === "" || engine.locales.includes(prefs.locale) ? engine.locales : [prefs.locale, ...engine.locales];
  return (
    <Section testId="settings-dictation" title="Dictation" note={engine.note ?? NOTE}>
      <Row label="Dictation key" hint="Hold to talk, release to insert. Tap to start, press again to stop. Esc cancels.">
        <div className="flex items-start gap-2">
          <HotkeyRecorder
            testId="dictation-hotkey"
            value={prefs.hotkey}
            other={{ value: prefs.commandHotkey, name: "voice command key" }}
            onChange={(hotkey) => setDictationPrefs({ hotkey })}
          />
          {prefs.hotkey === null ? (
            <ActionButton
              testId="dictation-hotkey-reset"
              // Its default is the command key's now: record another instead.
              disabled={sameKey(DEFAULT_HOTKEY, prefs.commandHotkey)}
              onClick={() => setDictationPrefs({ hotkey: DEFAULT_HOTKEY })}
            >
              Turn on
            </ActionButton>
          ) : (
            <ActionButton testId="dictation-hotkey-off" onClick={() => setDictationPrefs({ hotkey: null })}>
              Turn off
            </ActionButton>
          )}
        </div>
      </Row>
      <Row
        label="Voice command key"
        hint="Hold, say a command, release. Send, approve and stop wait 3 seconds with Undo; deny asks first."
      >
        <div className="flex items-start gap-2">
          <HotkeyRecorder
            testId="dictation-command-hotkey"
            value={prefs.commandHotkey}
            other={{ value: prefs.hotkey, name: "dictation key" }}
            onChange={(commandHotkey) => setDictationPrefs({ commandHotkey })}
          />
          {prefs.commandHotkey === null ? (
            <ActionButton
              testId="dictation-command-hotkey-reset"
              disabled={sameKey(DEFAULT_COMMAND_HOTKEY, prefs.hotkey)}
              onClick={() => setDictationPrefs({ commandHotkey: DEFAULT_COMMAND_HOTKEY })}
            >
              Turn on
            </ActionButton>
          ) : (
            <ActionButton testId="dictation-command-hotkey-off" onClick={() => setDictationPrefs({ commandHotkey: null })}>
              Turn off
            </ActionButton>
          )}
        </div>
      </Row>
      <details data-testid="dictation-commands" className="group px-4 py-2.5">
        <summary className="cursor-pointer text-[13px] text-text outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          Voice commands
        </summary>
        <p className="mt-1.5 text-xs text-text-muted">
          Say one on its own. Anything else is added to the composer as text; nothing is guessed.
        </p>
        <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          {COMMAND_HELP.map(({ id, label }) => (
            <div key={id} className="contents">
              <dt className="text-text">{label}</dt>
              <dd className="text-text-muted">{COMMAND_PHRASES[id].slice(0, 6).map((p) => `“${p}”`).join(", ")}</dd>
            </div>
          ))}
        </dl>
      </details>
      <Row label="Language" hint="Models download the first time a language is used.">
        <Select value={prefs.locale === "" ? SYSTEM : prefs.locale} onValueChange={(v) => setDictationPrefs({ locale: v === SYSTEM ? "" : v })}>
          <SelectTrigger data-testid="dictation-locale" aria-label="Dictation language" size="sm" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SYSTEM}>System language</SelectItem>
            {locales.map((tag) => (
              <SelectItem key={tag} value={tag}>
                {languageName(tag)}
                {engine.installed.has(tag) ? " · installed" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
      <div className="flex flex-col gap-1.5 px-4 py-2.5">
        <label htmlFor="dictation-words" className="text-[13px] text-text">
          Words to expect
        </label>
        <span className="text-xs text-text-muted">
          Project names, identifiers, people: one per line. The recogniser spells these as written.
        </span>
        <textarea
          id="dictation-words"
          data-testid="dictation-words"
          rows={4}
          value={wordsText}
          onChange={(e) => setWordsText(e.currentTarget.value)}
          onBlur={() => setDictationPrefs({ words: parseWords(wordsText) })}
          spellCheck={false}
          className="min-h-20 resize-y rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-text outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          placeholder={"Aftermath\nSpeechAnalyzer\nkanban-agent-pipeline"}
        />
      </div>
    </Section>
  );
}
