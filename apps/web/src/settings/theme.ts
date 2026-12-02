import { useSyncExternalStore } from "react";

/**
 * The app's colour themes. Each one only swaps the §7.8 tokens (`styles.css`, keyed on
 * `html[data-theme]`); every surface reads the tokens, so nothing else changes. All are dark:
 * code highlighting, diffs, terminals and diagrams are drawn for a dark background.
 */
export const THEMES = [
  { id: "graphite", label: "Graphite", hint: "Neutral greys (default)", swatch: ["#0d0d0d", "#232323", "#ececec"] },
  { id: "midnight", label: "Midnight", hint: "Cool navy blues", swatch: ["#0b0e14", "#1c2230", "#7aa2f7"] },
  { id: "ember", label: "Ember", hint: "Warm browns", swatch: ["#110e0c", "#26201b", "#f0a868"] },
  { id: "forest", label: "Forest", hint: "Deep greens", swatch: ["#0b100e", "#1c2520", "#6fcf97"] },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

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
