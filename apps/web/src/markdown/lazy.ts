import { useEffect, useState } from "react";
import type { CodeHighlighterPlugin, MathPlugin } from "streamdown";
import type { AftermathDiagramPlugin } from "./mermaid-plugin";

/*
 * The boot-side half of rich markdown: cheap checks for whether a message needs math or a
 * diagram, and hooks that load the matching chunk with a dynamic `import()` the first time one
 * does. KaTeX and mermaid (and KaTeX's CSS) are never part of the boot bundle, and a thread with
 * neither never requests them. Each plugin is one module-level object once loaded, so every
 * message gets the same identity and Streamdown's memo and processor cache hold.
 */

/** `$$`, or `$x…$` on one line: worth loading KaTeX (the currency guard sorts out prose). */
const MATH_DELIMITERS = /\$\$|\$[^\s$][^$\n]*\$/;
/** A ```mermaid / ~~~mermaid fence opening. */
const MERMAID_FENCE = /(^|\n)[ \t]*(```|~~~)[ \t]*mermaid\b/i;

/** True when the text opens a fenced code block (``` or ~~~). */
export const needsCode = (text: string): boolean => text.includes("```") || text.includes("~~~");

/** True when the text has math delimiters. */
export const needsMath = (text: string): boolean => text.includes("$") && MATH_DELIMITERS.test(text);

/** True when the text opens a mermaid fence. */
export const needsMermaid = (text: string): boolean => text.includes("mermaid") && MERMAID_FENCE.test(text);

/** A lazily imported plugin: loaded once, then shared; a failed load can be retried. */
const lazyPlugin = <T>(load: () => Promise<T>) => {
  let value: T | undefined;
  let pending: Promise<T> | null = null;
  return {
    current: (): T | undefined => value,
    load: (): Promise<T> => {
      pending ??= load().then(
        (loaded) => {
          value = loaded;
          return loaded;
        },
        (cause: unknown) => {
          pending = null;
          throw cause;
        },
      );
      return pending;
    },
  };
};

const code = lazyPlugin<CodeHighlighterPlugin>(() => import("@streamdown/code").then((m) => m.code));
const math = lazyPlugin(() => import("./math-plugin").then((m) => m.makeMathPlugin()));
const diagram = lazyPlugin(() => import("./mermaid-plugin").then((m) => m.mermaidPlugin));

/** Loads the plugin while `enabled`; undefined until loaded (and whenever not enabled). */
const useLazy = <T>(plugin: ReturnType<typeof lazyPlugin<T>>, enabled: boolean): T | undefined => {
  const [loaded, setLoaded] = useState<T | undefined>(plugin.current);
  useEffect(() => {
    if (!enabled || loaded !== undefined) return;
    let alive = true;
    plugin.load().then(
      (value) => {
        if (alive) setLoaded(value);
      },
      () => {
        // The chunk failed to load: the message renders without math / diagrams.
      },
    );
    return () => {
      alive = false;
    };
  }, [plugin, enabled, loaded]);
  return enabled ? (loaded ?? plugin.current()) : undefined;
};

/** Imperatively loads `@streamdown/code` (used by the idle Shiki preloader). */
export const loadCodePlugin = (): Promise<CodeHighlighterPlugin> => code.load();

/** Shiki code highlighting for Streamdown, loaded on first fenced code block. Stable identity once loaded. */
export const useCodePlugin = (enabled: boolean): CodeHighlighterPlugin | undefined => useLazy(code, enabled);

/** KaTeX math for Streamdown, loaded on first need. Stable identity once loaded. */
export const useMathPlugin = (enabled: boolean): MathPlugin | undefined => useLazy(math, enabled);

/** The queued mermaid renderer, loaded on first need. Stable identity once loaded. */
export const useMermaidPlugin = (enabled: boolean): AftermathDiagramPlugin | undefined => useLazy(diagram, enabled);
