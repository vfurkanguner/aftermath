import { code } from "@streamdown/code";
import { memo, useDeferredValue, useEffect, useMemo, useRef } from "react";
import { defaultRemarkPlugins } from "streamdown";
import type { Components, ControlsConfig, PluginConfig, StreamdownProps } from "streamdown";
import { MessageResponse } from "@/components/ai-elements/message";
import { motionAllowed } from "@/motion/reduced";
import { cn } from "@/lib/utils";
import { ALERT_ALLOWED_TAGS, AlertDiv, remarkAlerts } from "./alerts";
import { STREAM_FADE_ENABLED } from "./constants";
import { FootnoteLabelContext, MarkdownHeading2, MarkdownLink, MarkdownSection, useFootnoteScope } from "./footnotes";
import { TaskCheckbox } from "./task-checkbox";
import { needsMath, needsMermaid, useMathPlugin, useMermaidPlugin } from "./lazy";
import { MarkdownCode, MermaidScopeContext } from "./mermaid-block";
import "./markdown.css";

/*
 * The one entry point for agent-authored markdown (turn text, reasoning, card descriptions):
 * Streamdown with GitHub alerts, per-message footnotes, KaTeX math and mermaid diagrams. Math and
 * diagrams load lazily, only for a message that has them. Every object handed to Streamdown is
 * module-level or memoised, so a 500-turn thread never rebuilds a processor or re-renders a turn
 * that did not change. Controls are copy-only: a download is a blob anchor that would reach
 * Electron's download path.
 */

type PluggableList = NonNullable<StreamdownProps["remarkPlugins"]>;

export interface RichMarkdownProps {
  text: string;
  /** Unique per rendered message (footnote ids are prefixed with it). */
  scopeId: string;
  /**
   * True while this message itself receives deltas: Streamdown completes partial syntax (math
   * left as source) and disables its copy buttons. False on a finished part of an open turn.
   */
  streaming: boolean;
  /** True while the message's turn is open: no diagram renders until it ends. Defaults to `streaming`. */
  holdDiagrams?: boolean;
  variant: "turn" | "reasoning" | "card";
  components?: Components;
  remarkPlugins?: PluggableList;
}

const CONTROLS: ControlsConfig = {
  table: { copy: true, download: false, fullscreen: true },
  code: { copy: true, download: false },
  // No `mermaid` entry: diagrams are drawn by mermaid-block.tsx (S2), never by Streamdown, so its
  // mermaid controls (fullscreen, pan-zoom) do not exist here; the diagram has its own copy button.
  image: { download: false },
};

/** While a message streams: an unclosed `$$` / `$` stays source (no KaTeX error per delta). */
const REMEND_STREAMING: NonNullable<StreamdownProps["remend"]> = { katex: false, inlineKatex: false };

/**
 * A raw `<source>` (in `<picture>`, `<video>`, `<audio>`) passes the sanitizer with its `srcset`,
 * and an image request is the one fetch the sanitizer does not stop. Images go through
 * Streamdown's own `img` handling; a `<source>` is never drawn.
 */
const NoSource = (): null => null;

const BASE_COMPONENTS: Components = {
  a: MarkdownLink,
  code: MarkdownCode,
  div: AlertDiv,
  section: MarkdownSection,
  h2: MarkdownHeading2,
  source: NoSource,
  input: TaskCheckbox,
};

const DEFAULT_REMARK = Object.values(defaultRemarkPlugins);

/** One extended list per caller list (callers pass module-level arrays), so identity is stable. */
const withAlerts = new WeakMap<PluggableList, PluggableList>();
const remarkFor = (list: PluggableList | undefined): PluggableList => {
  const base = list ?? DEFAULT_REMARK;
  let extended = withAlerts.get(base);
  if (extended === undefined) {
    extended = [...base, remarkAlerts];
    withAlerts.set(base, extended);
  }
  return extended;
};

/** One merged map per caller map (callers pass module-level objects). */
const mergedComponents = new WeakMap<Components, Components>();
const componentsFor = (extra: Components | undefined): Components => {
  if (extra === undefined) return BASE_COMPONENTS;
  let merged = mergedComponents.get(extra);
  if (merged === undefined) {
    merged = { ...BASE_COMPONENTS, ...extra };
    mergedComponents.set(extra, merged);
  }
  return merged;
};

/** One plugin object per loaded state (code alone, + math), shared by every message. */
const PLUGINS_CODE: PluginConfig = { code };
let pluginsWithMath: { math: NonNullable<PluginConfig["math"]>; plugins: PluginConfig } | null = null;
const pluginsFor = (math: PluginConfig["math"]): PluginConfig => {
  if (math === undefined) return PLUGINS_CODE;
  if (pluginsWithMath?.math !== math) pluginsWithMath = { math, plugins: { code, math } };
  return pluginsWithMath.plugins;
};

/** Boxes of wide content that scroll sideways: each must take keyboard focus (G21). */
const SCROLLER_SELECTOR =
  '[data-streamdown="code-block-body"], [data-streamdown="table-wrapper"] > div:last-child, .katex-display';
const SCROLLER_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['[data-streamdown="code-block-body"]', "Code"],
  ['[data-streamdown="table-wrapper"] > div:last-child', "Table"],
  [".katex-display", "Formula"],
];
const SCROLLER_ATTR = "data-am-scroll";

/**
 * Makes every code, table and formula scroller of a finished message focusable and named. No
 * overflow is measured (no layout read per mounted turn, and a scroller that overflows only after
 * a later resize is covered too).
 */
const focusableScrollers = (root: Element): void => {
  for (const el of root.querySelectorAll<HTMLElement>(SCROLLER_SELECTOR)) {
    if (el.hasAttribute(SCROLLER_ATTR)) continue;
    el.setAttribute(SCROLLER_ATTR, "");
    el.tabIndex = 0;
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", SCROLLER_LABELS.find(([selector]) => el.matches(selector))?.[1] ?? "Content");
  }
};

const VARIANT_CLASS: Record<RichMarkdownProps["variant"], string | undefined> = {
  turn: undefined,
  reasoning: "am-md-reasoning",
  card: "am-md-card",
};

function RichMarkdownImpl({
  text,
  scopeId,
  streaming: streamingNow,
  holdDiagrams: holdDiagramsNow = streamingNow,
  variant,
  components,
  remarkPlugins,
}: RichMarkdownProps) {
  // Review P10-M2: the end of a stream flips Streamdown's `isAnimating` and `remend`, which re-runs
  // the repair over the whole text and re-renders every code block (its copy button). For a long
  // message that is tens of ms, and it used to land in the same task as the last delta's render:
  // one long task at the end of a giant fence. Deferred, the flip renders after that task, as an
  // interruptible background render, so the last delta's frame is not made longer by it.
  const streaming = useDeferredValue(streamingNow);
  const holdDiagrams = useDeferredValue(holdDiagramsNow);
  const math = useMathPlugin(needsMath(text));
  const mermaid = useMermaidPlugin(needsMermaid(text));
  const footnotes = useFootnoteScope(scopeId, text);
  // A hidden sentinel just before the message root: its next sibling is the root to scan.
  const sentinel = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (streaming) return;
    const root = sentinel.current?.nextElementSibling;
    if (root != null) focusableScrollers(root);
  }, [streaming, text, math]);
  const mermaidScope = useMemo(() => ({ holdDiagrams, plugin: mermaid }), [holdDiagrams, mermaid]);
  return (
    <MermaidScopeContext.Provider value={mermaidScope}>
      <FootnoteLabelContext.Provider value={footnotes.labelId}>
      <span ref={sentinel} hidden />
      <MessageResponse
        data-md-root=""
        className={cn("am-md", VARIANT_CLASS[variant])}
        plugins={pluginsFor(math)}
        components={componentsFor(components)}
        remarkPlugins={remarkFor(remarkPlugins)}
        remarkRehypeOptions={footnotes.remarkRehypeOptions}
        allowedTags={ALERT_ALLOWED_TAGS}
        controls={CONTROLS}
        isAnimating={streaming}
        remend={streaming ? REMEND_STREAMING : undefined}
        animated={STREAM_FADE_ENABLED && motionAllowed()}
      >
        {text}
      </MessageResponse>
      </FootnoteLabelContext.Provider>
    </MermaidScopeContext.Provider>
  );
}

/** Agent-authored markdown. Re-renders only when one of its own props changed. */
export const RichMarkdown = memo(RichMarkdownImpl);
