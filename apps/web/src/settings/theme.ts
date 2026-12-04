import { useSyncExternalStore } from "react";

/**
 * The app's colour themes. Each one only swaps the §7.8 tokens (`styles.css`, keyed on
 * `html[data-theme]`); every surface reads the tokens. Its `scheme` goes on `html[data-scheme]`:
 * it drives `color-scheme`, the `dark:` variant, code highlighting and diffs. The terminal and
 * diagrams keep their dark canvas in every theme (ANSI colours are drawn for one).
 */
export const THEMES = [
  { id: "graphite", label: "Graphite", hint: "Neutral greys (default)", scheme: "dark", swatch: ["#0d0d0d", "#232323", "#ececec"] },
  { id: "onyx", label: "Onyx", hint: "True black", scheme: "dark", swatch: ["#000000", "#1c1c1c", "#f2f2f2"] },
  { id: "charcoal", label: "Charcoal", hint: "Softer neutral grey", scheme: "dark", swatch: ["#1e1e1e", "#323232", "#ededed"] },
  { id: "stone", label: "Stone", hint: "Neutral, faintly warm", scheme: "dark", swatch: ["#151413", "#2a2826", "#ecebe9"] },
  { id: "midnight", label: "Midnight", hint: "Cool navy blues", scheme: "dark", swatch: ["#0b0e14", "#1c2230", "#7aa2f7"] },
  { id: "ember", label: "Ember", hint: "Warm browns", scheme: "dark", swatch: ["#110e0c", "#26201b", "#f0a868"] },
  { id: "forest", label: "Forest", hint: "Deep greens", scheme: "dark", swatch: ["#0b100e", "#1c2520", "#6fcf97"] },
  { id: "daylight", label: "Daylight", hint: "Light, neutral", scheme: "light", swatch: ["#ffffff", "#ececee", "#007aff"] },
  { id: "mist", label: "Mist", hint: "Light, cool slate", scheme: "light", swatch: ["#f8f9fb", "#e6eaf0", "#3a6df0"] },
  { id: "sage", label: "Sage", hint: "Light, soft green", scheme: "light", swatch: ["#f8faf8", "#e5ece7", "#2e8b57"] },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];
export type ThemeScheme = (typeof THEMES)[number]["scheme"];

export const schemeOf = (id: ThemeId): ThemeScheme => THEMES.find((t) => t.id === id)?.scheme ?? "dark";

export const DEFAULT_THEME: ThemeId = "graphite";
/** Per profile, like the side panel's layout: a window's look, not a shared setting. */
const STORAGE_KEY = "aftermath.theme";

const isThemeId = (v: unknown): v is ThemeId => THEMES.some((t) => t.id === v);

const read = (): ThemeId => {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return isThemeId(v) ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
};

let current: ThemeId = DEFAULT_THEME;
const listeners = new Set<() => void>();

const apply = (id: ThemeId): void => {
  document.documentElement.dataset.theme = id;
  document.documentElement.dataset.scheme = schemeOf(id);
  // The desktop window paints this colour before the page (and on the next launch): no dark flash
  // under a light theme. Each theme's first swatch is its --bg.
  window.aftermathShell?.setWindowBackground?.(THEMES.find((t) => t.id === id)?.swatch[0] ?? "#0d0d0d");
};

/** Applies the saved theme; called once before the first render, so no frame shows the default. */
export const initTheme = (): void => {
  current = read();
  apply(current);
  // Another window of the same profile changed it: follow.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    const next = read();
    if (next === current) return;
    current = next;
    apply(next);
    for (const l of listeners) l();
  });
};

export const setTheme = (id: ThemeId): void => {
  if (id === current) return;
  current = id;
  apply(id);
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Storage unavailable: the choice holds for this session only.
  }
  for (const l of listeners) l();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const getTheme = (): ThemeId => current;

export const useTheme = (): ThemeId => useSyncExternalStore(subscribe, getTheme);

/** Light or dark, following the chosen theme. */
export const useThemeScheme = (): ThemeScheme => schemeOf(useTheme());
