import { useEffect, useState } from "react";

/*
 * The recogniser's languages, for Settings › Dictation and the composer's language menu. The
 * desktop's helper says which it supports and which have their model on this Mac; until it has
 * answered (or where there is no helper) a short common list stands in.
 */

/** Shown when the recogniser has not said which languages it has (not started yet, or unavailable). */
export const COMMON_LOCALES = ["en-US", "en-GB", "tr-TR", "de-DE", "fr-FR", "es-ES", "it-IT", "pt-BR", "ja-JP", "zh-CN"];

export interface EngineLocales {
  readonly locales: readonly string[];
  readonly installed: ReadonlySet<string>;
  /** Why the list is the stand-in one, for Settings; `null` once the helper has answered. */
  readonly note: string | null;
}

const FALLBACK: EngineLocales = { locales: COMMON_LOCALES, installed: new Set(), note: null };

/** The last answer, so a menu opened again shows it at once while it asks anew. */
let cached: EngineLocales | null = null;

const baseOf = (tag: string): string => tag.split("-")[0]?.toLowerCase() ?? tag;

/** `name` with its first letter capitalised the way `tag`'s language does it ("türkçe" → "Türkçe"). */
const capitalised = (name: string, tag: string): string => {
  try {
    return name.charAt(0).toLocaleUpperCase(tag) + name.slice(1);
  } catch {
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
};

/** `tag`'s language named in itself; `dialect` adds the region the shortest way ICU knows. */
const nativeName = (tag: string, dialect: boolean): string | null => {
  try {
    const names = new Intl.DisplayNames([tag], {
      type: "language",
      languageDisplay: dialect ? "dialect" : "standard",
      // Unknown to ICU: no name rather than the code dressed up as one.
      fallback: "none",
    });
    const name = names.of(dialect ? tag : baseOf(tag));
    return name === undefined ? null : capitalised(name, tag);
  } catch {
    return null;
  }
};

/**
 * A language as its own speakers name it, without a code: "Türkçe", "English", "Deutsch". Pass
 * `withRegion` when the list holds the same language twice: "American English", "British English".
 */
export const languageName = (tag: string, withRegion = false): string =>
  nativeName(tag, withRegion) ?? nativeName(tag, false) ?? tag;

/** Each of `tags` named for a list: the region only where two share a language. */
export const languageNames = (tags: readonly string[]): ReadonlyMap<string, string> => {
  const count = new Map<string, number>();
  for (const tag of tags) count.set(baseOf(tag), (count.get(baseOf(tag)) ?? 0) + 1);
  return new Map(tags.map((tag) => [tag, languageName(tag, (count.get(baseOf(tag)) ?? 0) > 1)]));
};

/**
 * The recogniser's languages, asked (with no microphone prompt) each time `active` turns true: a
 * model downloaded since shows as installed. Nothing is asked while inactive.
 */
export const useEngineLocales = (active = true): EngineLocales => {
  const [state, setState] = useState<EngineLocales>(() => cached ?? FALLBACK);
  useEffect(() => {
    if (!active) return;
    // Another menu or Settings may have asked since this one mounted: show its answer meanwhile.
    if (cached !== null) setState(cached);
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
        if (r.ok && r.locales.length > 0) {
          cached = { locales: r.locales, installed: new Set(r.installed), note: null };
          setState(cached);
        } else if (!r.ok && r.reason === "unsupported-os") setState((s) => ({ ...s, note: "Dictation needs macOS 26 or later." }));
        else if (!r.ok) setState((s) => ({ ...s, note: "On-device speech recognition isn't available right now." }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [active]);
  return state;
};
