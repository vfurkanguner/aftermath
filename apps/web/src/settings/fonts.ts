import { useSyncExternalStore } from "react";

/**
 * The app's fonts: one for the interface and one for code (`font-mono`: code blocks, branches,
 * paths, diffs). The defaults, Inter and JetBrains Mono (UI v3), ship with the app
 * (`public/fonts`, `@font-face` in styles.css), so every Mac draws the same; the rest ship with
 * macOS. Nothing is downloaded and the CSP stays closed. Each stack ends in the system font, so a
 * missing face falls back cleanly. Applied as `--font-ui` / `--font-code` on `html` (styles.css
 * reads them); kept per profile, like the theme. The terminal keeps its own font.
 */
const SYSTEM_STACK = `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`;
const MONO_FALLBACK = `ui-monospace, SFMono-Regular, Menlo, monospace`;

export const UI_FONTS = [
  { id: "inter", label: "Inter", stack: `"Inter", ${SYSTEM_STACK}` },
  { id: "system", label: "System", stack: SYSTEM_STACK },
  { id: "rounded", label: "SF Rounded", stack: `"SF Pro Rounded", ${SYSTEM_STACK}` },
  { id: "avenir", label: "Avenir Next", stack: `"Avenir Next", Avenir, ${SYSTEM_STACK}` },
  { id: "helvetica", label: "Helvetica Neue", stack: `"Helvetica Neue", Helvetica, ${SYSTEM_STACK}` },
  // New York is a hidden system face (like SF Mono) and Chromium ignores `ui-serif`: Charter it is.
  { id: "serif", label: "Charter", stack: `Charter, Georgia, serif` },
] as const;

/* SF Mono is not reachable from the app's Chromium (it is a hidden system face): Menlo is named for what it is. */
export const CODE_FONTS = [
  { id: "jetbrains", label: "JetBrains Mono", stack: `"JetBrains Mono", ${MONO_FALLBACK}` },
  { id: "menlo", label: "Menlo", stack: `Menlo, ${MONO_FALLBACK}` },
  { id: "monaco", label: "Monaco", stack: `Monaco, ${MONO_FALLBACK}` },
  { id: "andale", label: "Andale Mono", stack: `"Andale Mono", ${MONO_FALLBACK}` },
  { id: "courier", label: "Courier New", stack: `"Courier New", ${MONO_FALLBACK}` },
] as const;

export type UiFontId = (typeof UI_FONTS)[number]["id"];
export type CodeFontId = (typeof CODE_FONTS)[number]["id"];

const UI_KEY = "aftermath.font.ui";
const CODE_KEY = "aftermath.font.code";
/**
 * Bumped when the defaults change. Before 2 the defaults were System and Menlo, and a stored value
 * cannot tell a deliberate pick of them from a return to the default, so the move to Inter and
 * JetBrains Mono resets both once; any other stored choice stays.
 */
const VERSION_KEY = "aftermath.font.version";
const VERSION = "2";
export const DEFAULT_UI: UiFontId = "inter";
export const DEFAULT_CODE: CodeFontId = "jetbrains";

const isUi = (v: unknown): v is UiFontId => UI_FONTS.some((f) => f.id === v);
const isCode = (v: unknown): v is CodeFontId => CODE_FONTS.some((f) => f.id === v);

const readKey = <T extends string>(key: string, is: (v: unknown) => v is T, fallback: T): T => {
  try {
    const v = window.localStorage.getItem(key);
    return is(v) ? v : fallback;
  } catch {
    return fallback;
  }
};

let ui: UiFontId = DEFAULT_UI;
let code: CodeFontId = DEFAULT_CODE;
const listeners = new Set<() => void>();

/** One-time moves of stored choices to the current defaults (see VERSION_KEY). */
const migrate = (): void => {
  try {
    const store = window.localStorage;
    if (store.getItem(VERSION_KEY) === VERSION) return;
    if (store.getItem(UI_KEY) === "system") store.removeItem(UI_KEY);
    if (store.getItem(CODE_KEY) === "menlo") store.removeItem(CODE_KEY);
    store.setItem(VERSION_KEY, VERSION);
  } catch {
    // Storage unavailable: nothing stored to move.
  }
};

const apply = (): void => {
  const root = document.documentElement;
  root.style.setProperty("--font-ui", UI_FONTS.find((f) => f.id === ui)?.stack ?? UI_FONTS[0].stack);
  root.style.setProperty("--font-code", CODE_FONTS.find((f) => f.id === code)?.stack ?? CODE_FONTS[0].stack);
  root.dataset.fontUi = ui;
  root.dataset.fontCode = code;
};

const notify = (): void => {
  for (const l of listeners) l();
};

/** Applies the saved fonts before the first render; follows another window of the same profile. */
export const initFonts = (): void => {
  migrate();
  ui = readKey(UI_KEY, isUi, DEFAULT_UI);
  code = readKey(CODE_KEY, isCode, DEFAULT_CODE);
  apply();
  window.addEventListener("storage", (e) => {
    if (e.key !== UI_KEY && e.key !== CODE_KEY) return;
    ui = readKey(UI_KEY, isUi, DEFAULT_UI);
    code = readKey(CODE_KEY, isCode, DEFAULT_CODE);
    apply();
    notify();
  });
};

const save = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice holds for this session only.
  }
};

export const setUiFont = (id: UiFontId): void => {
  if (id === ui) return;
  ui = id;
  apply();
  save(UI_KEY, id);
  notify();
};

export const setCodeFont = (id: CodeFontId): void => {
  if (id === code) return;
  code = id;
  apply();
  save(CODE_KEY, id);
  notify();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useUiFont = (): UiFontId => useSyncExternalStore(subscribe, () => ui);
export const useCodeFont = (): CodeFontId => useSyncExternalStore(subscribe, () => code);
