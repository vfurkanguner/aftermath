import { useSyncExternalStore } from "react";

export {
  DEFAULT_THEME,
  schemeOf,
  THEME_STORAGE_KEY,
  THEMES,
  type ThemeId,
  type ThemeScheme,
} from "./theme-list";
import { DEFAULT_THEME, schemeOf, THEME_STORAGE_KEY, THEMES, type ThemeId, type ThemeScheme } from "./theme-list";

const isThemeId = (v: unknown): v is ThemeId => THEMES.some((t) => t.id === v);

const read = (): ThemeId => {
  try {
    const v = window.localStorage.getItem(THEME_STORAGE_KEY);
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
    if (e.key !== THEME_STORAGE_KEY) return;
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
    window.localStorage.setItem(THEME_STORAGE_KEY, id);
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
