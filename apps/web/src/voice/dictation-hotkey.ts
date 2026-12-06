import { activeChatPanelId } from "@/dock/dock-store";
import { currentCommandHotkey, currentHotkey } from "./dictation-prefs";
import {
  dictationActive,
  dictationAvailable,
  type DictationPurpose,
  escapeDictation,
  getDictationView,
  keepListening,
  startDictation,
  stopDictation,
  stopOnBlur,
  warmDictation,
} from "./dictation";
import { type Hotkey, isCombo, isPress, isRelease, TAP_MS } from "./hotkey";

/** Settings' key recorder while it listens (`dictation-section.tsx`). */
const RECORDING_SELECTOR = '[data-recording="true"]';

/*
 * The voice keys, anywhere in the window. The dictation key: hold it to talk and let go to put the
 * text in the active chat's composer; tap it to start and press it again to stop. The command key
 * works the same way, but what is said is a voice command (`command-runner.ts`). Esc stops a send
 * on its way, else drops the running one; Enter during a dictation stops it, inserts and sends.
 * Never during IME composition or on auto-repeat.
 */

/**
 * Where Enter belongs to the focused control, not the dictation: another field, a button, a menu.
 * The mic button is not one: a click on it leaves the focus there, and Enter then still sends.
 */
const ENTER_OWNERS = 'input, textarea:not([data-testid="composer-input"]), select, button:not([data-testid="dictation-button"]), a[href], [contenteditable="true"], [role="menuitem"], [role="option"], [role="dialog"]';

/** Enter while a dictation listens: stop, insert, send (as Enter in the composer would). */
const isDictationEnter = (e: KeyboardEvent): boolean => {
  if (e.key !== "Enter" || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.repeat || e.isComposing) return false;
  const view = getDictationView();
  if (view.purpose !== "dictate" || view.phase === "idle" || view.phase === "finishing") return false;
  return !(e.target instanceof Element && e.target.closest(ENTER_OWNERS) !== null);
};

/** The composer the keys act on: the active chat panel's, else the one last focused. */
let lastFocusedPanel: string | null = null;
export const noteComposerFocus = (panelId: string | null): void => {
  if (panelId !== null) lastFocusedPanel = panelId;
  // The first focus starts the recogniser, so the first dictation does not wait for it.
  warmDictation();
};
const targetPanel = (): string | null => activeChatPanelId() ?? lastFocusedPanel;

/** Which voice key `e` is, if either. */
const keyOf = (e: KeyboardEvent): { readonly hotkey: Hotkey; readonly purpose: DictationPurpose } | null => {
  const dictate = currentHotkey();
  if (dictate !== null && isCombo(dictate, e)) return { hotkey: dictate, purpose: "dictate" };
  const command = currentCommandHotkey();
  if (command !== null && isCombo(command, e)) return { hotkey: command, purpose: "command" };
  return null;
};

/** Capture-phase listeners on `window`; returns their disposer. */
export const installDictationHotkey = (): (() => void) => {
  /** A press of the key that started a session, until its release. */
  let held: { readonly at: number; readonly hotkey: Hotkey } | null = null;

  const onKeyDown = (e: KeyboardEvent): void => {
    // Settings is recording a new key: the press is its, not a dictation.
    if (e.target instanceof Element && e.target.closest(RECORDING_SELECTOR) !== null) return;
    if (e.key === "Escape" && dictationActive()) {
      e.preventDefault();
      e.stopPropagation();
      held = null;
      escapeDictation();
      return;
    }
    if (isDictationEnter(e)) {
      e.preventDefault();
      e.stopPropagation();
      held = null;
      stopDictation({ send: true });
      return;
    }
    const key = keyOf(e);
    // No recogniser in this window (a host's window, a browser): the keys stay ordinary keys.
    if (key === null || !dictationAvailable()) return;
    // The key is the dictation's, whatever has focus, auto-repeats too: a held ⌥Space would
    // otherwise type no-break spaces for as long as it is held.
    e.preventDefault();
    e.stopPropagation();
    if (!isPress(key.hotkey, e)) return;
    if (dictationActive()) {
      // A tapped session is running: either key's press ends it.
      held = null;
      stopDictation();
      return;
    }
    // A command acts only on the chat in view: "send" or "approve" must never reach a hidden one.
    // Dictation may fall back to the composer last focused (the text waits there to be read).
    const panelId = key.purpose === "command" ? activeChatPanelId() : targetPanel();
    // Dictation needs a composer; a command may act on the dock alone ("open the board").
    if (key.purpose === "dictate" && panelId === null) return;
    held = { at: performance.now(), hotkey: key.hotkey };
    void startDictation(panelId, "hold", key.purpose);
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (held === null || !isRelease(held.hotkey, e)) return;
    const quick = performance.now() - held.at < TAP_MS;
    held = null;
    if (quick) keepListening();
    else stopDictation();
  };

  const onBlur = (): void => {
    held = null;
    stopOnBlur();
  };

  window.addEventListener("keydown", onKeyDown, { capture: true });
  window.addEventListener("keyup", onKeyUp, { capture: true });
  window.addEventListener("blur", onBlur);
  return () => {
    window.removeEventListener("keydown", onKeyDown, { capture: true });
    window.removeEventListener("keyup", onKeyUp, { capture: true });
    window.removeEventListener("blur", onBlur);
  };
};
