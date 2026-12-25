import { type CSSProperties, useEffect, useState } from "react";
import { loadCodePlugin } from "@/markdown/lazy";

/** One coloured piece of a line; draw it inside `.shiki-dual` (each theme reads its own colour). */
export type Token = { readonly content: string; readonly style?: CSSProperties };

/** A file's language as the highlighter names it: its extension. */
const languageOf = (path: string): string => /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

/** The lines of `code` in the app's code colours; null until they are ready, and for a language the app does not know. */
export const useTokens = (code: string, path: string): ReadonlyArray<ReadonlyArray<Token>> | null => {
  const [lines, setLines] = useState<{ readonly code: string; readonly tokens: ReadonlyArray<ReadonlyArray<Token>> } | null>(null);
  useEffect(() => {
    const language = languageOf(path);
    if (code === "" || language === "") return;
    let alive = true;
    void loadCodePlugin().then(
      (plugin) => {
        type Language = Parameters<typeof plugin.supportsLanguage>[0];
        if (!alive || !plugin.supportsLanguage(language as Language)) return;
        const take = (r: { readonly tokens: ReadonlyArray<ReadonlyArray<{ readonly content: string; readonly htmlStyle?: unknown }>> }) => {
          if (!alive) return;
          setLines({ code, tokens: r.tokens.map((l) => l.map((t) => ({ content: t.content, ...(typeof t.htmlStyle === "object" && t.htmlStyle !== null ? { style: t.htmlStyle as CSSProperties } : {}) }))) });
        };
        const now = plugin.highlight({ code, language: language as Language, themes: plugin.getThemes() }, take);
        if (now !== null) take(now);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [code, path]);
  return lines?.code === code ? lines.tokens : null;
};
