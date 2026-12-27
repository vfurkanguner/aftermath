import { runInTerminal } from "@/dock/panel-openers";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { createContext, createElement, isValidElement, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CodeBlock, CodeBlockCopyButton, defaultComponents, StreamdownContext, useIsCodeFenceIncomplete } from "streamdown";
import type { ExtraProps, StreamdownContextType } from "streamdown";
import { MERMAID_SOURCE_MAX_CHARS } from "./constants";
import type { AftermathDiagramPlugin, MermaidOutcome } from "./mermaid-plugin";
import { commandsToLookUp, isShellLanguage, shellBlock, terminalInput } from "./run-command";
import { HtmlRenderToggle } from "@/frames/html-render";
import { Icon } from "@/components/ui/icon";
import { SwapIcon } from "@/components/ui/swap-icon";
import { chatPathCandidate, parsePathLine, type ChatPathInfo, type PathScope } from "@aftermath/contracts";
import { openChatPath, PathScopeContext, useChatPath, useCommandsKnown } from "./local-lookups";
import { openInEditorLater } from "@/side/editor/open-later";
import { InsideLinkContext } from "./footnotes";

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
      <SwapIcon name={copied ? "check" : "copy"} size="sm" />
    </button>
  );
}

type Result = { source: string; theme: string; outcome: Exclude<MermaidOutcome, { kind: "cancelled" }> };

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

/*
 * The live theme (`<html data-theme>`), watched by one shared observer. A diagram's colours are
 * baked into its SVG, so a mounted diagram renders again when the theme changes (the cache is keyed
 * by theme in mermaid-plugin.ts); the old SVG stays on screen until the new one lands.
 */
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

const subscribeTheme = (onChange: () => void): (() => void) => {
  themeListeners.add(onChange);
  if (themeObserver === null) {
    themeObserver = new MutationObserver(() => {
      for (const listener of themeListeners) listener();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return () => {
    themeListeners.delete(onChange);
    if (themeListeners.size === 0) {
      themeObserver?.disconnect();
      themeObserver = null;
    }
  };
};

const documentTheme = (): string => document.documentElement.dataset.theme ?? "";
const serverTheme = (): string => "";

const useDocumentTheme = (): string => useSyncExternalStore(subscribeTheme, documentTheme, serverTheme);

function MermaidCode(props: CodeProps) {
  const source = codeText(props.children);
  const incomplete = useIsCodeFenceIncomplete();
  const theme = useDocumentTheme();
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
        if (!cancelled && outcome.kind !== "cancelled") setResult({ source, theme, outcome });
      }, () => undefined);
    return () => {
      cancelled = true;
    };
    // `theme`: a theme switch misses the cache (keyed by theme) and renders this source again.
  }, [ready, cached !== undefined, plugin, source, theme]);

  const fresh =
    cached !== undefined
      ? ({ kind: "rendered", ...cached } as const)
      : ready && result?.source === source && result.theme === theme
        ? result.outcome
        : null;
  // While a theme switch renders again, the diagram drawn last for this source stays up.
  const lastShown = useRef<Result | null>(null);
  if (fresh !== null) lastShown.current = { source, theme, outcome: fresh };
  const outcome = fresh ?? (ready && lastShown.current?.source === source ? lastShown.current.outcome : null);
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
      <div className="am-mermaid-svg" data-am-scroll="" tabIndex={0} role="group" aria-label="Diagram" dangerouslySetInnerHTML={{ __html: svg ?? "" }} />
      <CopySource source={source} />
    </div>
  );
}

/**
 * Review m-3 (P10-M2 root fix): the live Streamdown context, for the one control inside a code
 * block that must follow the stream (the copy button is disabled while the message streams).
 */
const LiveStreamdownContext = createContext<StreamdownContextType | null>(null);

/** The copy control, under the LIVE context: the end of a stream re-renders this button only. */
function LiveCopyButton() {
  const live = useContext(LiveStreamdownContext);
  const button = <CodeBlockCopyButton />;
  return live === null ? button : <StreamdownContext.Provider value={live}>{button}</StreamdownContext.Provider>;
}

/**
 * The chat thread a message's shell fences run in (▶ types them into that chat's terminal). Not
 * provided (reasoning, card descriptions): no ▶ is drawn.
 */
import { CodeRunThreadContext } from "./contexts";

export { CodeRunThreadContext };

const RUN_LABEL = "Run in terminal";
const RUN_FAILED_LABEL = "Could not run in a terminal";
const RUN_RESULT_RESET_MS = 2_000;

type RunState = "idle" | "running" | "sent" | "failed";

/**
 * ▶ on a shell fence: one click types the block's commands into the chat's terminal and runs them
 * (run-command.ts has the rules). Disabled while the message streams, like the copy button, so a
 * half-written command never runs; a second click while one is on its way does nothing.
 */
function LiveRunButton({ threadId, lines }: { threadId: string; lines: readonly string[] }) {
  const live = useContext(LiveStreamdownContext);
  const incomplete = useIsCodeFenceIncomplete();
  const [state, setState] = useState<RunState>("idle");
  useEffect(() => {
    if (state !== "sent" && state !== "failed") return;
    const timer = window.setTimeout(() => setState("idle"), RUN_RESULT_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  const disabled = live?.isAnimating === true || incomplete || state === "running";
  const label = state === "failed" ? RUN_FAILED_LABEL : RUN_LABEL;
  const glyph = state === "running" ? "spinner" : state === "sent" ? "check" : state === "failed" ? "error" : "play";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-testid="code-run-button"
      data-state={state}
      disabled={disabled}
      className="cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 data-[state=failed]:text-danger"
      onClick={() => {
        setState("running");
        void runInTerminal(threadId, terminalInput(lines)).then(
          (result) => setState(result === "sent" ? "sent" : "failed"),
          () => setState("failed"),
        );
      }}
    >
      <Icon name={glyph} aria-hidden="true" size="sm" className={state === "running" ? "animate-spin" : undefined} />
    </button>
  );
}

/**
 * ▶ on an unlabeled fence: drawn once the fence has finished streaming and every command word in
 * it is a shell word or an executable on the owner's PATH (asked of the server). Until then, and
 * for prose or code in no shell, nothing is drawn.
 */
function UnlabeledRunButton({ threadId, lines, heads }: { threadId: string; lines: readonly string[]; heads: readonly string[] }) {
  const live = useContext(LiveStreamdownContext);
  const incomplete = useIsCodeFenceIncomplete();
  const settled = live?.isAnimating !== true && !incomplete;
  const names = useMemo(() => (settled ? commandsToLookUp(heads, lines) : null), [settled, heads, lines]);
  const known = useCommandsKnown(names);
  return names !== null && known === true ? <LiveRunButton threadId={threadId} lines={lines} /> : null;
}

/** Streamdown's `<code>` metastring switches (its own `startLine=` and `noLineNumbers`). */
const START_LINE = /startLine=(\d+)/;
const NO_LINE_NUMBERS = /\bnoLineNumbers\b/;

/**
 * The live context with `isAnimating` pinned to false, kept as ONE object while nothing else in
 * it changes. A code block's body reads the Streamdown context (for Streamdown's sticky scroll,
 * which follows the newest line inside the max-height box, 400 px by default), so the stream-end
 * flip of `isAnimating` used to re-render the whole highlighted body (2 000 lines of token spans
 * for a giant fence). Under this value the body does not re-render at all, and the follow
 * behaviour it would have given is restored by `useFollowNewestLine` instead (review R2-m1).
 */
function usePinnedContext(live: StreamdownContextType): StreamdownContextType {
  const pinned = useRef<StreamdownContextType | null>(null);
  const prev = pinned.current;
  const keys = Object.keys(live) as (keyof StreamdownContextType)[];
  const same =
    prev !== null &&
    keys.length === Object.keys(prev).length &&
    keys.every((k) => k === "isAnimating" || prev[k] === live[k]);
  if (!same) pinned.current = { ...live, isAnimating: false };
  return pinned.current!;
}

const FOLLOW_BOTTOM_SLACK_PX = 8;
const FOLLOW_SETTLE_MS = 3_000;
const CODE_BODY_SELECTOR = '[data-streamdown="code-block-body"]';

/**
 * Streamdown's follow-to-newest-line for the code box, kept out of the memoised body: while the
 * stream is live, each new `code` scrolls the box to its bottom, unless the user scrolled up
 * inside it (a scroll that ends within a few px of the bottom follows again). A new stream
 * starts following again. The scroll events are caught on the wrapper, so a body that replaces
 * itself (plain to highlighted) keeps being tracked.
 */
function useFollowNewestLine(code: string, streaming: boolean) {
  const wrapper = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const wasStreaming = useRef(false);
  const settleUntil = useRef(0);
  const ownTop = useRef<number | null>(null);
  const scrollDown = useRef<() => void>(() => undefined);
  useEffect(() => {
    const root = wrapper.current;
    if (root === null) return;
    let frame = 0;
    scrollDown.current = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const body = root.querySelector<HTMLElement>(CODE_BODY_SELECTOR);
        if (!body || !following.current) return;
        body.scrollTo({ top: body.scrollHeight, behavior: "instant" });
        ownTop.current = body.scrollTop;
      });
    };
    const onScroll = (event: Event) => {
      const body = event.target;
      if (!(body instanceof HTMLElement) || !body.matches(CODE_BODY_SELECTOR)) return;
      // Our own scroll lands on the position we set; content that grew since is not the user leaving.
      if (ownTop.current !== null && Math.abs(body.scrollTop - ownTop.current) < 1) return;
      following.current = body.scrollHeight - body.scrollTop - body.clientHeight < FOLLOW_BOTTOM_SLACK_PX;
    };
    // The highlighted body lands after the last delta (and replaces the plain one): follow it too,
    // for a short settle window after the stream ends.
    const observer = new MutationObserver(() => {
      if (wasStreaming.current || Date.now() < settleUntil.current) scrollDown.current();
    });
    observer.observe(root, { childList: true, subtree: true });
    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      root.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, []);
  useEffect(() => {
    if (streaming && !wasStreaming.current) following.current = true;
    if (wasStreaming.current && !streaming) settleUntil.current = Date.now() + FOLLOW_SETTLE_MS;
    wasStreaming.current = streaming;
    if (streaming || Date.now() < settleUntil.current) scrollDown.current();
  }, [code, streaming]);
  return wrapper;
}

/**
 * A fenced code block as Streamdown's own `code` component draws it (same DOM, same body, same
 * copy control), except that its body never depends on `isAnimating` (review m-3): the block
 * element is memoised on what the body shows and rendered under a pinned context, and only the
 * copy button reads the live one.
 */
function StableCodeBlock(props: CodeProps) {
  const live = useContext(StreamdownContext);
  const pinned = usePinnedContext(live);
  const wrapper = useFollowNewestLine(codeText(props.children), live.isAnimating === true);
  const incomplete = useIsCodeFenceIncomplete();
  const { node, className, children, ...attrs } = props;
  const { "data-block": _block, ...rest } = attrs as typeof attrs & { "data-block"?: unknown };
  const language = className?.match(LANGUAGE_CLASS)?.[1] ?? "";
  const meta = (node?.properties as { metastring?: string } | undefined)?.metastring;
  const startMatch = meta?.match(START_LINE);
  const startValue = startMatch ? Number.parseInt(startMatch[1]!, 10) : undefined;
  const startLine = startValue !== undefined && startValue >= 1 ? startValue : undefined;
  const lineNumbers = !(meta !== undefined && NO_LINE_NUMBERS.test(meta)) && live.lineNumbers !== false;
  const code = codeText(children);
  const controls = live.controls;
  const codeControls = typeof controls === "boolean" ? controls : controls.code;
  const copy =
    codeControls !== false && (typeof codeControls !== "object" || codeControls === null || codeControls.copy !== false);
  const runThreadId = useContext(CodeRunThreadContext);
  // Shell fences, and unlabeled ones (checked further by UnlabeledRunButton); never another language.
  const unlabeled = language === "";
  const runBlock = useMemo(
    () => (runThreadId !== null && (unlabeled || isShellLanguage(language)) ? shellBlock(code) : null),
    [runThreadId, unlabeled, language, code],
  );
  // Streamdown hands a fresh attribute object every render: the memo keys on its serialised value.
  const restKey = JSON.stringify(rest);
  const block = useMemo(
    () => (
      <CodeBlock
        className={className}
        code={code}
        isIncomplete={incomplete}
        language={language}
        lineNumbers={lineNumbers}
        startLine={startLine}
        {...rest}
      >
        {runThreadId === null || runBlock === null ? null : unlabeled ? (
          <UnlabeledRunButton threadId={runThreadId} lines={runBlock.lines} heads={runBlock.heads} />
        ) : (
          <LiveRunButton threadId={runThreadId} lines={runBlock.lines} />
        )}
        {copy ? <LiveCopyButton /> : null}
      </CodeBlock>
    ),
    [className, code, incomplete, language, lineNumbers, startLine, copy, restKey, runThreadId, runBlock, unlabeled],
  );
  // HTML render: an ```html fence in a chat gets Preview once it has finished streaming.
  const htmlPreview =
    runThreadId !== null && HTML_LANGUAGES.has(language.toLowerCase()) ? (
      <HtmlRenderToggle threadId={runThreadId} source={{ kind: "block", html: code }} ready={!incomplete && live.isAnimating !== true} label="Preview" />
    ) : null;
  return (
    <LiveStreamdownContext.Provider value={live}>
      <div ref={wrapper} className="contents">
        <StreamdownContext.Provider value={pinned}>{block}</StreamdownContext.Provider>
        {htmlPreview}
      </div>
    </LiveStreamdownContext.Provider>
  );
}

/** Fence languages HTML render previews. */
const HTML_LANGUAGES = new Set(["html", "htm"]);

/**
 * Inline code. In a chat, a `path:line` reference (`apps/web/src/x.tsx:120`) is a link that opens
 * the file in the chat's Editor tab at that line (side panel, 2026-12-10); not inside a link.
 */
function InlineCode(props: CodeProps) {
  const threadId = useContext(CodeRunThreadContext);
  const scope = useContext(PathScopeContext);
  // Inside a link's text the link wins: a button may not sit in an `<a>`.
  const inLink = useContext(InsideLinkContext);
  const text = typeof props.children === "string" ? props.children : null;
  const ref = threadId === null || text === null || inLink ? null : parsePathLine(text);
  if (ref === null && scope !== null && text !== null && !inLink && chatPathCandidate(text) !== null) {
    // The Editor opens on the chat's thread; in the card drawer, on the card's (as its review findings do).
    return <ChatPathCode scope={scope} editorThreadId={threadId ?? scope.threadId} text={text} codeProps={props} />;
  }
  if (threadId === null || ref === null) return createElement(DefaultCode, props);
  return (
    <button
      type="button"
      data-testid="code-path-link"
      data-path={ref.path}
      data-line={ref.line}
      title={`Open ${ref.path} at line ${ref.line} in the Editor`}
      className="cursor-pointer rounded-sm text-link underline-offset-2 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      onClick={() => openInEditorLater({ threadId, path: ref.path, line: ref.line, column: ref.column })}
    >
      {createElement(DefaultCode, props)}
    </button>
  );
}

type PathActionState = "idle" | "busy" | "failed";

/** One path action: an icon button, a spinner while it is on its way, the server's refusal as its title. */
function PathAction({
  testId,
  label,
  icon,
  onRun,
}: {
  testId: string;
  label: string;
  icon: "external" | "folderOpen" | "fileCode";
  onRun: () => Promise<string | null>;
}) {
  const [state, setState] = useState<PathActionState>("idle");
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    if (state !== "failed") return;
    const timer = window.setTimeout(() => setState("idle"), RUN_RESULT_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  const title = state === "failed" && why !== null ? `${label}: ${why}` : label;
  return (
    <button
      type="button"
      data-testid={testId}
      data-state={state}
      aria-label={title}
      title={title}
      disabled={state === "busy"}
      className="inline-flex cursor-pointer items-center self-center rounded-sm p-0.5 text-text-muted hover:bg-surface-2 hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-wait data-[state=failed]:text-danger"
      onClick={() => {
        setState("busy");
        void onRun().then(
          (error) => {
            setWhy(error);
            setState(error === null ? "idle" : "failed");
          },
          () => setState("failed"),
        );
      }}
    >
      <Icon
        name={state === "busy" ? "spinner" : state === "failed" ? "error" : icon}
        aria-hidden="true"
        size="sm"
        className={state === "busy" ? "animate-spin" : undefined}
      />
    </button>
  );
}

const refusalText = (error: unknown): string => {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : "Could not reach the app";
};

/**
 * Inline code naming a file or folder that exists (absolute, `~/…`, or in the chat's checkout):
 * Open (its default app; a folder in Finder), Show in Finder, and for a text file in the checkout
 * Open in Editor. An app, script or installer gets Show in Finder only. Looked up once the message
 * has finished streaming; until the server answers, or when nothing is there, it is plain code.
 */
function ChatPathCode({
  scope,
  editorThreadId,
  text,
  codeProps,
}: {
  scope: PathScope;
  editorThreadId: string | null;
  text: string;
  codeProps: CodeProps;
}) {
  const live = useContext(StreamdownContext);
  const info: ChatPathInfo | undefined = useChatPath(live.isAnimating === true ? null : scope, text);
  const code = createElement(DefaultCode, codeProps);
  if (info === undefined || info.kind === null) return code;
  const act = (how: "open" | "reveal") => async () => {
    const r = await openChatPath(scope, text, how);
    return r.ok ? null : refusalText(r.error);
  };
  const editorPath = info.editorPath;
  return (
    <span data-testid="chat-path" data-path={text} data-kind={info.kind} data-openable={info.openable} className="inline-flex items-baseline gap-0.5">
      {code}
      {info.openable ? (
        <PathAction testId="chat-path-open" label={info.kind === "dir" ? "Open in Finder" : "Open"} icon="external" onRun={act("open")} />
      ) : null}
      <PathAction testId="chat-path-reveal" label="Show in Finder" icon="folderOpen" onRun={act("reveal")} />
      {editorPath !== null && editorThreadId !== null ? (
        <PathAction
          testId="chat-path-editor"
          label="Open in Editor"
          icon="fileCode"
          onRun={async () => {
            openInEditorLater({ threadId: editorThreadId, path: editorPath, line: null });
            return null;
          }}
        />
      ) : null}
    </span>
  );
}

/** Streamdown `components.code`: mermaid fences go to MermaidCode, other fences to StableCodeBlock. */
export function MarkdownCode(props: CodeProps) {
  const live = useContext(StreamdownContext);
  if (!("data-block" in props)) return <InlineCode {...props} />;
  const language = props.className?.match(LANGUAGE_CLASS)?.[1] ?? "";
  if (language === "mermaid") return <MermaidCode {...props} />;
  // A raw language is drawn by Streamdown's own raw renderer.
  if (live.codeBlockRawLanguages?.includes(language) === true) return createElement(DefaultCode, props);
  return <StableCodeBlock {...props} />;
}
