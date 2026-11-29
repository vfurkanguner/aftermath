import { CheckIcon, CopyIcon } from "lucide-react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { createContext, createElement, isValidElement, useContext, useEffect, useMemo, useRef, useState } from "react";
import { defaultComponents, useIsCodeFenceIncomplete } from "streamdown";
import type { ExtraProps } from "streamdown";
import { MERMAID_SOURCE_MAX_CHARS } from "./constants";
import type { AftermathDiagramPlugin, MermaidOutcome } from "./mermaid-plugin";

/*
 * ```mermaid fences, through Streamdown's `components.code` (spike S2: its DiagramPlugin path
 * renders on every delta while a message streams). States, on `md-mermaid[data-state]`:
 *   pending   — the turn is still open, the fence is unclosed, or the chunk is loading: the source
 *               shows as an ordinary code block and nothing renders;
 *   rendered  — the SVG (mermaid's strict mode sanitizes it);
 *   error     — the source plus mermaid's message, in `danger`;
 *   too-large — over MERMAID_SOURCE_MAX_CHARS: the source as plain text (no highlighting) plus
 *               "Diagram too large to render";
 * A source that would fetch or link is refused by mermaid-plugin.ts and shows as `error`.
 */

interface MermaidScope {
  /** True while this message's turn is open: no diagram renders until it ends. */
  holdDiagrams: boolean;
  /** The lazy renderer, once its chunk loaded. */
  plugin: AftermathDiagramPlugin | undefined;
}

export const MermaidScopeContext = createContext<MermaidScope>({ holdDiagrams: false, plugin: undefined });

const TOO_LARGE_COPY = "Diagram too large to render";
const COPY_LABEL = "Copy diagram source";
const COPIED_RESET_MS = 1_500;
const LANGUAGE_CLASS = /(?:^|\s)language-([^\s]+)/;

type CodeProps = ComponentProps<"code"> & ExtraProps;

const DefaultCode = defaultComponents.code as (props: CodeProps) => ReactElement | null;

/** The fence's text, as Streamdown reads it (a string child, or an element wrapping one). */
const codeText = (children: ReactNode): string => {
  if (typeof children === "string") return children;
  if (isValidElement<{ children?: unknown }>(children) && typeof children.props.children === "string") {
    return children.props.children;
  }
  return "";
};

function CopySource({ source }: { source: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-label={COPY_LABEL}
      title={COPY_LABEL}
      className="absolute top-2 right-2 rounded-md p-1.5 text-text-muted hover:bg-surface-2 hover:text-text"
      onClick={() => {
        void navigator.clipboard.writeText(source).then(
          () => setCopied(true),
          () => undefined,
        );
      }}
    >
      {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </button>
  );
}

type Result = { source: string; outcome: Exclude<MermaidOutcome, { kind: "cancelled" }> };

let instanceCounter = 0;

/**
 * The SVG under this mount's own id: every internal id (and each `url(#…)` / `href="#…"` to it)
 * is built from the render's unique token, so swapping the token keeps a cached diagram shown
 * twice from repeating ids (a `url(#marker)` would otherwise resolve to the other copy).
 */
const useInstanceSvg = (svg: string | undefined, token: string | undefined): string | undefined => {
  const [instanceId] = useState(() => `am-mermaid-m${(instanceCounter += 1)}`);
  return useMemo(
    () => (svg === undefined || token === undefined ? undefined : svg.replaceAll(token, instanceId)),
    [svg, token, instanceId],
  );
};

/** A capped source: plain text, never through the highlighter (a 2 MB fence must not freeze shiki). */
function PlainSource({ source }: { source: string }) {
  return (
    <pre className="my-4 max-h-[400px] overflow-auto rounded-xl border border-border bg-surface p-3 font-mono text-xs text-text">
      <code>{source}</code>
    </pre>
  );
}

function MermaidCode(props: CodeProps) {
  const source = codeText(props.children);
  const incomplete = useIsCodeFenceIncomplete();
  const { holdDiagrams, plugin } = useContext(MermaidScopeContext);
  const holdRef = useRef(holdDiagrams);
  holdRef.current = holdDiagrams;
  const tooLarge = source.length > MERMAID_SOURCE_MAX_CHARS;
  const ready = !tooLarge && !holdDiagrams && !incomplete && plugin !== undefined;
  const cached = ready ? plugin.cached(source) : undefined;
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    if (!ready || cached !== undefined) return;
    let cancelled = false;
    plugin
      .renderQueued(source, { isStreaming: () => holdRef.current, cancelled: () => cancelled })
      .then((outcome) => {
        if (!cancelled && outcome.kind !== "cancelled") setResult({ source, outcome });
      }, () => undefined);
    return () => {
      cancelled = true;
    };
  }, [ready, cached !== undefined, plugin, source]);

  const outcome =
    cached !== undefined
      ? ({ kind: "rendered", ...cached } as const)
      : ready && result?.source === source
        ? result.outcome
        : null;
  const rendered = outcome?.kind === "rendered" ? outcome : undefined;
  const svg = useInstanceSvg(rendered?.svg, rendered?.token);

  if (tooLarge) {
    return (
      <div data-testid="md-mermaid" data-state="too-large">
        <PlainSource source={source} />
        <div className="-mt-2 mb-4 text-xs text-text-muted">{TOO_LARGE_COPY}</div>
      </div>
    );
  }
  const fallback = <DefaultCode {...props} />;
  if (outcome === null) {
    return (
      <div data-testid="md-mermaid" data-state="pending">
        {fallback}
      </div>
    );
  }
  if (outcome.kind === "error") {
    return (
      <div data-testid="md-mermaid" data-state="error">
        {fallback}
        <div className="-mt-2 mb-4 text-xs whitespace-pre-wrap text-danger">{outcome.message}</div>
      </div>
    );
  }
  return (
    <div data-testid="md-mermaid" data-state="rendered" className="am-mermaid relative my-4">
      {/* mermaid's strict output, then filtered inert in mermaid-plugin.ts (no fetch, no link). */}
      <div className="am-mermaid-svg" data-am-scroll="" tabIndex={0} role="region" aria-label="Diagram" dangerouslySetInnerHTML={{ __html: svg ?? "" }} />
      <CopySource source={source} />
    </div>
  );
}

/** Streamdown `components.code`: mermaid fences go to MermaidCode, everything else to Streamdown's own. */
export function MarkdownCode(props: CodeProps) {
  const language = "data-block" in props ? props.className?.match(LANGUAGE_CLASS)?.[1] : undefined;
  return language === "mermaid" ? <MermaidCode {...props} /> : createElement(DefaultCode, props);
}
