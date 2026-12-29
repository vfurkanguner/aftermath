import type { DiffBase, DiffFile, DiffResult } from "@aftermath/contracts";
import { disposeHighlighter, preloadHighlighter, Virtualizer } from "@pierre/diffs";
import { VirtualizerContext } from "@pierre/diffs/react";
import {
  createContext,
  type ReactNode,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DiffCounts } from "@/chat/chat-header";
import { ErrorBoundary, errorTag } from "@/components/error-boundary";
import { type DiffError, invalidateWorkdir, useDiff, useDiffSummary } from "@/data/diff";
import { useThreadRepos } from "@/repos/repos-store";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { CommentCount, CommentedDiff, CommentRepo, CommentsOf } from "@/comments/line-notes";
import { type DiffStyle, FileDiffBody, mayHaveDiff, PIERRE_LIGHT_THEME, PIERRE_THEME, sameFile } from "./file-diff";
import { Icon } from "@/components/ui/icon";

/*
 * The review pane: the thread's working tree against its base, one collapsible row per file.
 *
 * Visible first: the listing asks patches only for the files near the viewport; a file that
 * comes near later has its patch fetched then (batched). Only the files within one viewport
 * height of the visible area mount a diff (an IntersectionObserver with a 100% root margin);
 * the rest are placeholders at their measured (or estimated) height, and a diff that scrolls
 * out is unmounted again. Inside a mounted diff, `@pierre/diffs`' own Virtualizer windows the
 * lines. While the pane's tab is hidden nothing is fetched and no diff is mounted (so the
 * shared highlighter may be disposed); shown again, it refreshes and returns to its scroll.
 */

const DIFF_STYLE_KEY = "aftermath.review.diffStyle";
const DEFAULT_DIFF_STYLE: DiffStyle = "split";
/** Files start expanded until their summed (estimated) patch bytes reach this. */
const EXPANDED_PATCH_BYTES = 200 * 1024;
/** Estimated patch bytes per changed line, for files whose patch is not loaded yet. */
const EST_PATCH_BYTES_PER_LINE = 48;
/** `@pierre/diffs`' row height, for a placeholder's estimated height. */
const LINE_HEIGHT_PX = 20;
/** Rows a hunk adds beyond its changed lines (its separator and some context), for the estimate. */
const HUNK_EXTRA_ROWS = 3;
/** Mount the diffs within one viewport height above and below the visible area. */
const NEAR_VIEWPORT_MARGIN = "100% 0px";
/** The shared highlighter is kept this long after the last shown pane goes, for a quick reopen. */
const HIGHLIGHTER_DISPOSE_AFTER_MS = 30_000;
const SHA_SHOWN = 7;
/** While its agent works, a thread of several repositories is read again this often. */
const LIVE_MS = 3_000;

const readDiffStyle = (otherwise: DiffStyle = DEFAULT_DIFF_STYLE): DiffStyle => {
  try {
    const v = window.localStorage.getItem(DIFF_STYLE_KEY);
    return v === "unified" || v === "split" ? v : otherwise;
  } catch {
    return otherwise;
  }
};
const writeDiffStyle = (style: DiffStyle): void => {
  try {
    window.localStorage.setItem(DIFF_STYLE_KEY, style);
  } catch {
    // Storage blocked: the choice lasts for this pane only.
  }
};

// The highlighter `@pierre/diffs` shares between all its diffs: disposed a while after the
// last shown pane closes or is hidden, so no grammars are held for a review nobody sees.
let shownPanes = 0;
let disposeTimer: ReturnType<typeof setTimeout> | null = null;
const paneShown = (): void => {
  shownPanes += 1;
  if (disposeTimer !== null) clearTimeout(disposeTimer);
  disposeTimer = null;
  // The shared highlighter (engine and theme) builds while the listing is fetched, not after
  // the first patch arrives. The same single instance every diff then uses.
  preloadHighlighter({ themes: [PIERRE_THEME, PIERRE_LIGHT_THEME], langs: ["text"], preferredHighlighter: "shiki-js" }).catch(
    (error: unknown) => console.warn("[aftermath] highlighter preload failed:", errorTag(error)),
  );
};
const paneGone = (): void => {
  shownPanes -= 1;
  if (shownPanes > 0) return;
  disposeTimer = setTimeout(() => {
    disposeTimer = null;
    if (shownPanes === 0) void disposeHighlighter();
  }, HIGHLIGHTER_DISPOSE_AFTER_MS);
};

const FAILURE_COPY: Record<DiffError, string> = {
  timeout: "Git took too long to compute the diff.",
  "git-error": "Git could not compute the diff.",
  "output-too-large": "The diff is too large to compute.",
  "git-missing": "Git was not found. Install git to see changes.",
  "unsupported-repo":
    "This partial clone needs a newer git to diff without fetching, so it was not diffed.",
  disconnected: "Not connected to the server.",
  unavailable: "The diff is unavailable for this thread.",
};

const baseLabel = (base: DiffBase): string => {
  if (base.kind === "branch-point") {
    // A card's worktree: against the commit its branch was cut from. Detached root: no branch name.
    const sha = base.sha.slice(0, SHA_SHOWN);
    return base.baseRef === null ? `Changes vs ${sha}` : `Changes vs ${base.baseRef} @${sha}`;
  }
  return base.sha === null ? "Changes (no commits yet)" : `Changes vs HEAD @${base.sha.slice(0, SHA_SHOWN)}`;
};

const STATUS_LETTER: Record<DiffFile["status"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  "type-changed": "T",
  unmerged: "U",
};
const STATUS_TITLE: Record<DiffFile["status"], string> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
  renamed: "Renamed",
  "type-changed": "Type changed",
  unmerged: "Unmerged (conflict)",
};

/**
 * A path as shown: C0/C1 controls, bidi formatting, zero-width and line/paragraph separator
 * characters become visible `\u{…}` escapes, so a name cannot reorder, hide or split what is
 * displayed around it. Built from code points: the source holds no invisible character.
 */
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls
  [0x007f, 0x009f], // DEL, C1 controls
  [0x061c, 0x061c], // ARABIC LETTER MARK
  [0x200b, 0x200f], // zero-width space/non-joiner/joiner, LRM, RLM
  [0x2028, 0x202e], // line/paragraph separators, bidi embeddings and overrides
  [0x2060, 0x2069], // word joiner, invisible operators, bidi isolates
  [0xfeff, 0xfeff], // zero-width no-break space (BOM)
];
const hex = (n: number): string => `\\u${n.toString(16).padStart(4, "0")}`;
const UNSAFE_CHARS = new RegExp(`[${UNSAFE_RANGES.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join("")}]`, "g");
export const visiblePath = (path: string): string =>
  path.replace(UNSAFE_CHARS, (c) => `\\u{${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}}`);

/**
 * Patch bytes, estimated from the line counts so the choice is the same before and after a patch
 * loads. A file that never gets a diff (too large, binary: a one-line notice) costs nothing, so
 * one huge file at the top does not leave every file after it collapsed.
 */
const estimatedBytes = (f: DiffFile): number =>
  mayHaveDiff(f) ? ((f.additions ?? 0) + (f.deletions ?? 0)) * EST_PATCH_BYTES_PER_LINE : 0;

/** Paths of the files that start expanded: in order, until the bytes before one reach the cap. */
const initiallyExpanded = (files: readonly DiffFile[]): Set<string> => {
  const open = new Set<string>();
  let bytes = 0;
  for (const f of files) {
    if (bytes >= EXPANDED_PATCH_BYTES) break;
    open.add(f.path);
    bytes += estimatedBytes(f);
  }
  return open;
};

const countOf = (s: string, needle: string): number => {
  let n = 0;
  for (let i = s.indexOf(needle); i !== -1; i = s.indexOf(needle, i + needle.length)) n += 1;
  return n;
};

/**
 * `(changed rows + 3 × hunks) × 20px`, capped by the patch's line count. Changed rows are
 * additions + deletions in unified style, and the larger of the two in split style (a change
 * block's two sides share rows). Before the patch loads, one hunk and no cap.
 */
const estimateHeight = (file: DiffFile, style: DiffStyle): number => {
  const adds = file.additions ?? 0;
  const dels = file.deletions ?? 0;
  const changed = style === "split" ? Math.max(adds, dels) : adds + dels;
  const patch = file.patch;
  if (patch === null) return (Math.max(changed, 1) + HUNK_EXTRA_ROWS) * LINE_HEIGHT_PX;
  const lines = countOf(patch, "\n") + 1;
  const hunks = countOf(patch, "\n@@") + (patch.startsWith("@@") ? 1 : 0);
  return Math.min(changed + HUNK_EXTRA_ROWS * hunks, lines) * LINE_HEIGHT_PX;
};

/** What the pane gives every file row. */
interface ScrollContext {
  /** Registers an element for near/far changes and for its size; returns the disposer. */
  readonly observe: (el: Element, onNear: (near: boolean) => void, onSize: (h: number) => void) => () => void;
  readonly visible: boolean;
  /**
   * Called after a body's own commit with its height before it: when the body lies above the
   * view, the scroll moves by its change, so what the reader sees stays put. Returns the height.
   */
  readonly keepAbove: (el: HTMLElement, before: number | null) => number;
}
const ScrollCtx = createContext<ScrollContext | null>(null);
/** What a listing gives its file rows. */
interface PaneContext {
  readonly want: (path: string, wanted: boolean) => void;
  /** Measured body heights, by style and path: a placeholder keeps the size its diff had. */
  readonly heights: Map<string, number>;
  /** Files whose patch could not be fetched, with why. */
  readonly failures: ReadonlyMap<string, DiffError>;
  readonly retry: (path: string) => void;
}
const PaneCtx = createContext<PaneContext | null>(null);

/** A file's diff, mounted only while near the viewport (and shown); a sized placeholder otherwise. */
function LazyDiff({ file, diffStyle }: { file: DiffFile; diffStyle: DiffStyle }) {
  const ctx = useContext(PaneCtx);
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const key = `${diffStyle}|${file.path}`;
  const keyRef = useRef(key);
  keyRef.current = key;
  const { observe, visible, keepAbove } = useContext(ScrollCtx) ?? {};
  const { want, heights, failures, retry } = ctx ?? {};
  /** The body's last known height: from its commits, and from the size observer in between. */
  const lastHeight = useRef<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null || observe === undefined || heights === undefined) return;
    return observe(el, setNear, (h) => {
      heights.set(keyRef.current, h);
      // A change pierre makes inside a mounted diff is pierre's to anchor: only tracked here.
      lastHeight.current = h;
    });
  }, [observe, heights]);
  // A swap this component makes (placeholder, loading, diff) keeps the view still.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || keepAbove === undefined) return;
    lastHeight.current = keepAbove(el, lastHeight.current);
  });
  const active = near && visible === true;
  const path = file.path;
  useEffect(() => {
    if (want === undefined || !active) return;
    want(path, true);
    return () => want(path, false);
  }, [want, path, active]);
  const loaded = file.omitted !== "not-requested";
  const failed = loaded ? undefined : failures?.get(path);
  const height = heights?.get(key) ?? estimateHeight(file, diffStyle);
  return (
    <div
      ref={ref}
      data-testid="review-file-body"
      data-mounted={active && loaded ? "true" : "false"}
      style={active && loaded ? undefined : { height }}
      // A focused diff draws the same ring as in the Changes tab (UI audit: focus-invisible).
      className={cn(
        "[&_diffs-container:focus-within:not(:has(:focus))]:outline-2 [&_diffs-container:focus-within:not(:has(:focus))]:-outline-offset-2 [&_diffs-container:focus-within:not(:has(:focus))]:outline-text",
        active && !loaded && "overflow-hidden",
      )}
    >
      {active && failed !== undefined ? (
        <div data-testid="review-file-failed" className="flex items-center gap-2 px-4 py-3 text-[12px] text-text-muted">
          <span>{`Could not load this diff. ${FAILURE_COPY[failed]}`}</span>
          <button
            type="button"
            data-testid="review-file-retry"
            onClick={() => retry?.(path)}
            className="rounded border border-border px-2 py-0.5 text-text hover:bg-surface-2"
          >
            Retry
          </button>
        </div>
      ) : active ? (
        <CommentedDiff file={file} diffStyle={diffStyle} />
      ) : null}
    </div>
  );
}

type RowProps = {
  file: DiffFile;
  expanded: boolean;
  onToggle: (path: string) => void;
  diffStyle: DiffStyle;
};

const FileRow = memo(
  function FileRow({ file, expanded, onToggle, diffStyle }: RowProps) {
    const name = visiblePath(
      file.oldPath !== undefined ? `${file.oldPath} → ${file.path}` : file.path,
    );
    const counted = file.additions !== null && file.deletions !== null;
    return (
      <section
        data-testid="review-file"
        data-path={file.path}
        data-status={file.status}
        data-kind={file.kind}
        data-expanded={expanded ? "true" : "false"}
        className="border-b border-border"
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onToggle(file.path)}
          className="flex h-8 w-full items-center gap-2 bg-surface px-3 text-left text-[12px] hover:bg-surface-2"
        >
          <Icon
            name="chevronRight"
            size="auto"
            aria-hidden
            className={cn("size-3.5 shrink-0 text-text-muted transition-transform", expanded && "rotate-90")}
          />
          <span
            title={STATUS_TITLE[file.status]}
            className={cn(
              "w-3 shrink-0 text-center font-mono text-[11px]",
              file.status === "unmerged" ? "text-danger" : "text-text-muted",
            )}
          >
            {STATUS_LETTER[file.status]}
          </span>
          <bdi data-testid="review-file-name" className="min-w-0 flex-1 truncate font-mono text-text" title={name}>
            {name}
          </bdi>
          {file.status === "unmerged" ? (
            <span data-testid="review-conflict" className="shrink-0 rounded bg-surface-2 px-1.5 text-[11px] text-danger">
              Conflict
            </span>
          ) : null}
          <CommentCount path={file.path} />
          {counted ? (
            <DiffCounts
              additions={file.additions ?? 0}
              deletions={file.deletions ?? 0}
              muted={(file.additions ?? 0) + (file.deletions ?? 0) === 0}
            />
          ) : null}
        </button>
        {expanded ? (
          mayHaveDiff(file) ? (
            <LazyDiff file={file} diffStyle={diffStyle} />
          ) : (
            <FileDiffBody file={file} diffStyle={diffStyle} />
          )
        ) : null}
      </section>
    );
  },
  (a: RowProps, b: RowProps) =>
    a.expanded === b.expanded &&
    a.onToggle === b.onToggle &&
    a.diffStyle === b.diffStyle &&
    sameFile(a.file, b.file),
);

function FileList({ result, diffStyle }: { result: Extract<DiffResult, { state: "ok" }>; diffStyle: DiffStyle }) {
  const defaults = useMemo(() => initiallyExpanded(result.files), [result.files]);
  // The viewer's own toggles, by path: they survive a refresh of the same file.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;
  const onToggle = useCallback(
    (path: string) =>
      setToggled((prev) => {
        const next = new Map(prev);
        next.set(path, !(prev.get(path) ?? defaultsRef.current.has(path)));
        return next;
      }),
    [],
  );
  if (result.files.length === 0 && result.omittedFiles === 0) {
    return (
      <div data-testid="review-empty" className="px-4 py-8 text-center text-[13px] text-text-muted">
        No changes
      </div>
    );
  }
  return (
    <>
      {result.files.map((f) => (
        <FileRow
          key={f.path}
          file={f}
          expanded={toggled.get(f.path) ?? defaults.has(f.path)}
          onToggle={onToggle}
          diffStyle={diffStyle}
        />
      ))}
      {result.omittedFiles > 0 ? (
        <div data-testid="review-omitted" className="px-4 py-3 text-[12px] text-text-muted">
          {`${result.omittedFiles} more files not shown`}
        </div>
      ) : null}
    </>
  );
}

/** One listing's files, with what their rows need of it. */
function Files({ result, diffStyle, want, failures, retry }: { result: Extract<DiffResult, { state: "ok" }>; diffStyle: DiffStyle } & Pick<PaneContext, "want" | "failures" | "retry">) {
  const [heights] = useState(() => new Map<string, number>());
  const ctx = useMemo<PaneContext>(() => ({ want, heights, failures, retry }), [want, heights, failures, retry]);
  return (
    <PaneCtx.Provider value={ctx}>
      <FileList result={result} diffStyle={diffStyle} />
    </PaneCtx.Provider>
  );
}

/** One repository of a thread that may change several: its name with its counts, then its files. */
function RepoFiles({ threadId, projectId, repo, diffStyle, visible }: { threadId: string; projectId: string; repo: { readonly id: string; readonly name: string }; diffStyle: DiffStyle; visible: boolean }) {
  const { result, error, want, failures, retry } = useDiff(threadId, projectId, visible, true, "default", repo.id);
  const ok = result?.state === "ok" ? result : null;
  return (
    <section data-testid="review-repo" data-repo={repo.name} data-state={result?.state ?? (error === null ? "loading" : "failed")} aria-label={repo.name}>
      <header className="sticky top-0 z-10 flex h-9.5 items-center gap-2.5 border-b border-border bg-bg px-3.5 text-ui-base">
        <Icon name="folder" size="sm" aria-hidden className="shrink-0 text-text-muted" />
        <h3 className="min-w-0 flex-1 truncate font-semibold text-text">{repo.name}</h3>
        {ok === null ? null : ok.totals.files === 0 ? (
          <span className="text-ui-sm text-text-muted">No changes</span>
        ) : (
          <span className="text-ui-sm">
            <DiffCounts additions={ok.totals.additions} deletions={ok.totals.deletions} approximate={ok.totals.approximate} />
          </span>
        )}
      </header>
      {error !== null || result?.state === "missing" || result?.state === "no-git" ? (
        <p className="border-b border-border px-3.5 py-3 text-ui-sm text-text-muted">{error !== null ? `${result === null ? "" : "Out of date: "}${FAILURE_COPY[error]}` : "Its folder could not be found."}</p>
      ) : null}
      {ok === null || ok.totals.files === 0 ? null : (
        <CommentRepo.Provider value={repo.name}>
          <Files result={ok} diffStyle={diffStyle} want={want} failures={failures} retry={retry} />
        </CommentRepo.Provider>
      )}
    </section>
  );
}

/**
 * The scroll area: owns the near-viewport observer, the size observer and `@pierre/diffs`'
 * line virtualizer. The browser's scroll anchoring is off (it is skipped in some layouts, and
 * would double pierre's own fix): a body swapped above the view moves the scroll by its change
 * itself (`keepAbove`), and pierre's virtualizer anchors what it changes inside a diff. The E2E
 * `review-visible-first-300` checks that every wheel step moves the view by its distance.
 */
function ReviewBody({ visible, children }: { visible: boolean; children: ReactNode }) {
  const [virtualizer] = useState(() => new Virtualizer());
  const [observe, setObserve] = useState<ScrollContext["observe"] | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shown = useRef(visible);
  /** Where the reader was, read only while the pane is shown and attached. */
  const kept = useRef(0);
  /** Re-observes every body, so near/far is recomputed from scratch (after a re-show). */
  const reobserve = useRef<() => void>(() => undefined);

  useEffect(() => {
    const root = rootRef.current;
    const content = contentRef.current;
    if (root === null || content === null) return;
    virtualizer.setup(root, content);
    const nearCbs = new Map<Element, (near: boolean) => void>();
    const sizeCbs = new Map<Element, (h: number) => void>();
    const io = new IntersectionObserver(
      (entries) => {
        // A detached (hidden) pane reports everything far: it is not the reader scrolling.
        if (!root.isConnected || root.clientHeight === 0) return;
        for (const e of entries) nearCbs.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const h = e.borderBoxSize[0]?.blockSize ?? e.contentRect.height;
        // Only a real, attached size: a hidden pane measures 0.
        if (h > 0 && e.target.isConnected) sizeCbs.get(e.target)?.(h);
      }
    });
    setObserve(() => (el: Element, onNear: (near: boolean) => void, onSize: (h: number) => void) => {
      nearCbs.set(el, onNear);
      sizeCbs.set(el, onSize);
      io.observe(el);
      ro.observe(el);
      return () => {
        io.unobserve(el);
        ro.unobserve(el);
        nearCbs.delete(el);
        sizeCbs.delete(el);
      };
    });
    reobserve.current = () => {
      for (const el of nearCbs.keys()) {
        io.unobserve(el);
        io.observe(el);
      }
    };
    const onScroll = (): void => {
      if (shown.current && root.isConnected && root.clientHeight > 0) kept.current = root.scrollTop;
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      reobserve.current = () => undefined;
      root.removeEventListener("scroll", onScroll);
      io.disconnect();
      ro.disconnect();
      nearCbs.clear();
      sizeCbs.clear();
      virtualizer.cleanUp();
    };
  }, [virtualizer]);

  // Shown again: the detached element lost its scroll position; put the reader back.
  useLayoutEffect(() => {
    const was = shown.current;
    shown.current = visible;
    const root = rootRef.current;
    if (!visible || was || root === null) return;
    root.scrollTop = kept.current;
    const frame = requestAnimationFrame(() => {
      if (root.isConnected && Math.abs(root.scrollTop - kept.current) > 1) root.scrollTop = kept.current;
      // Entries were ignored while hidden: recompute near/far wherever the view ended up, so a
      // diff left far away (a restore that did not land) is unmounted.
      reobserve.current();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  const keepAbove = useCallback((el: HTMLElement, before: number | null): number => {
    const h = el.offsetHeight;
    const root = rootRef.current;
    if (before === null || h === before || root === null || !root.isConnected || root.clientHeight === 0) return h;
    // Its top did not move (only what follows it did): above the view before the change?
    const top = el.getBoundingClientRect().top - root.getBoundingClientRect().top;
    if (top + before <= 0) root.scrollTop += h - before;
    return h;
  }, []);
  const ctx = useMemo<ScrollContext | null>(() => (observe === null ? null : { observe, visible, keepAbove }), [observe, visible, keepAbove]);
  return (
    <div
      ref={rootRef}
      data-testid="review-scroll"
      className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
    >
      <div ref={contentRef}>
        <VirtualizerContext.Provider value={virtualizer}>
          <ScrollCtx.Provider value={ctx}>{ctx !== null ? children : null}</ScrollCtx.Provider>
        </VirtualizerContext.Provider>
      </div>
    </div>
  );
}

function Notice({ testId, title, detail }: { testId: string; title: string; detail?: string }) {
  return (
    <div data-testid={testId} className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
      <p className="text-[13px] text-text">{title}</p>
      {detail !== undefined ? <p className="text-[12px] text-text-muted">{detail}</p> : null}
    </div>
  );
}

const HEADER_BUTTON =
  "inline-flex h-6 items-center justify-center rounded px-1.5 text-text-muted hover:bg-surface-2 hover:text-text";

function PaneButtons({ diffStyle, onStyle, loading, onRefresh, onClose }: { diffStyle: DiffStyle; onStyle: (style: DiffStyle) => void; loading: boolean; onRefresh: () => void; onClose?: (() => void) | undefined }) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <div
        data-testid="review-style"
        data-style={diffStyle}
        role="group"
        aria-label="Diff style"
        className="flex rounded border border-border p-px"
      >
        {(["split", "unified"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={diffStyle === s}
            onClick={() => {
                  onStyle(s);
                  writeDiffStyle(s);
                }}
            className={cn(
              "h-6 rounded-sm px-2 capitalize",
              diffStyle === s ? "bg-surface-2 text-text" : "hover:text-text",
            )}
          >
            {s}
          </button>
        ))}
      </div>
      <button
        type="button"
        data-testid="review-refresh"
        aria-label="Refresh changes"
        title="Refresh"
        onClick={onRefresh}
        className={HEADER_BUTTON}
      >
        <Icon name="refresh" size="auto" aria-hidden className={cn("size-3.5", loading && "animate-spin")} />
      </button>
      {onClose === undefined ? null : (
<button
        type="button"
        data-testid="review-close"
        aria-label="Close review"
        onClick={onClose}
        className={cn(HEADER_BUTTON, "@min-[720px]/dock:hidden")}
      >
        <Icon name="close" size="sm" aria-hidden />
      </button>
)}
    </div>
  );
}

/** The review pane, inside its own error boundary: a failure stays in the pane. */
export function ReviewPane(props: {
  threadId: string;
  projectId: string;
  /** The panel is shown: a hidden pane fetches nothing and mounts no diff. */
  visible: boolean;
  /** Closes the pane; its button shows only while the pane overlays a narrow panel. Absent in a side tab. */
  onClose?: () => void;
}) {
  return (
    <ErrorBoundary
      scope="review"
      fallback={(reset) => (
        <aside data-testid="review-pane" data-state="error" className="flex h-full w-full flex-col bg-bg">
          <div data-testid="review-error" role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-[13px] text-text">The review could not be displayed</p>
            <div className="flex gap-2">
              <button type="button" onClick={reset} className="h-7 rounded-md bg-surface-2 px-3 text-[12px] hover:bg-surface">
                Try again
              </button>
              {props.onClose === undefined ? null : (
<button type="button" onClick={props.onClose} className="h-7 rounded-md border border-border px-3 text-[12px] hover:bg-surface">
                Close review
              </button>
)}
            </div>
          </div>
        </aside>
      )}
    >
      <CommentsOf threadId={props.threadId}>
        <OneOrSeveral {...props} />
      </CommentsOf>
    </ErrorBoundary>
  );
}

type PaneProps = Parameters<typeof ReviewPane>[0];

function OneOrSeveral(props: PaneProps) {
  const repos = useThreadRepos(props.threadId);
  return repos.length > 1 ? <ReposPane {...props} repos={repos} /> : <ReviewPaneInner {...props} />;
}

/** The changes of a thread that may change several repositories, one after another. */
function ReposPane({ threadId, projectId, visible, onClose, repos }: PaneProps & { repos: ReadonlyArray<{ readonly id: string; readonly name: string }> }) {
  const { summary, refreshing } = useDiffSummary(threadId, projectId, true);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>(() => readDiffStyle("unified"));
  useShown(visible);
  const live = visible && useThreadMeta(threadId)?.status === "running";
  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") invalidateWorkdir(projectId, threadId);
    }, LIVE_MS);
    return () => window.clearInterval(id);
  }, [live, projectId, threadId]);
  const totals = summary?.state === "ok" ? summary.totals : null;
  return (
    <aside data-testid="review-pane" data-state={totals === null ? "loading" : "ok"} data-repos={repos.length} aria-label="Review changes" className="flex h-full min-h-0 w-full flex-col bg-bg">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3.5 text-ui-sm text-text-muted">
        {totals === null ? (
          <span className="text-text">Changes</span>
        ) : (
          <span data-testid="review-totals" className="flex min-w-0 items-center gap-2">
            <span className="truncate text-text">{`${totals.files} ${totals.files === 1 ? "file" : "files"} changed`}</span>
            <DiffCounts additions={totals.additions} deletions={totals.deletions} approximate={totals.approximate} muted={totals.files === 0} />
          </span>
        )}
        <PaneButtons diffStyle={diffStyle} onStyle={setDiffStyle} loading={refreshing} onRefresh={() => invalidateWorkdir(projectId, threadId)} onClose={onClose} />
      </header>
      <ReviewBody visible={visible}>
        {repos.map((repo) => (
          <RepoFiles key={repo.id} threadId={threadId} projectId={projectId} repo={repo} diffStyle={diffStyle} visible={visible} />
        ))}
      </ReviewBody>
    </aside>
  );
}

/** Counts a shown pane, for the shared highlighter's life. */
const useShown = (visible: boolean): void =>
  useEffect(() => {
    if (!visible) return;
    paneShown();
    return paneGone;
  }, [visible]);

function ReviewPaneInner({
  threadId,
  projectId,
  visible,
  onClose,
}: {
  threadId: string;
  projectId: string;
  visible: boolean;
  onClose?: (() => void) | undefined;
}) {
  const worktree = useThreadMeta(threadId)?.worktree !== undefined;
  const { result, loading, error, refresh, want, failures, retry, patchBytes, patchBytesPeak } = useDiff(
    threadId,
    projectId,
    visible,
    worktree,
  );
  const [diffStyle, setDiffStyle] = useState<DiffStyle>(() => readDiffStyle());
  useShown(visible);
  const state = result === null ? (error !== null ? "failed" : "loading") : result.state;
  const stale = result !== null && error !== null;
  const ok = result?.state === "ok" ? result : null;

  return (
    <aside
      data-testid="review-pane"
      data-state={state}
      data-stale={stale ? "true" : "false"}
      data-loading={loading ? "true" : "false"}
      data-patch-bytes={patchBytes}
      data-patch-bytes-peak={patchBytesPeak}
      aria-label="Review changes"
      className="flex h-full min-h-0 w-full flex-col bg-bg"
    >
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-[12px] text-text-muted">
        {ok !== null ? (
          <>
            <span data-testid="review-base" className="min-w-0 truncate text-text">
              {baseLabel(ok.base)}
            </span>
            <span data-testid="review-totals" className="flex shrink-0 items-center gap-1.5">
              <span>{`${ok.totals.files} ${ok.totals.files === 1 ? "file" : "files"}`}</span>
              <DiffCounts
                additions={ok.totals.additions}
                deletions={ok.totals.deletions}
                approximate={ok.totals.approximate}
                muted={ok.totals.files === 0}
              />
            </span>
          </>
        ) : (
          <span className="min-w-0 truncate text-text">Changes</span>
        )}
        <PaneButtons diffStyle={diffStyle} onStyle={setDiffStyle} loading={loading} onRefresh={refresh} onClose={onClose} />
      </header>
      {stale && error !== null ? (
        <div data-testid="review-stale" className="shrink-0 border-b border-border px-3 py-1.5 text-[12px] text-danger">
          {`Out of date: ${FAILURE_COPY[error]}`}
        </div>
      ) : null}
      {state === "loading" ? (
        <Notice testId="review-loading" title="Computing changes…" />
      ) : state === "failed" && error !== null ? (
        <Notice testId="review-failed" title="Could not compute the diff" detail={FAILURE_COPY[error]} />
      ) : state === "no-git" ? (
        <Notice testId="review-no-git" title="Not a git repository" detail="There is no history to compare this folder with." />
      ) : state === "missing" ? (
        <Notice testId="review-missing" title="Folder missing" detail="The project folder could not be found." />
      ) : ok !== null ? (
        <ReviewBody visible={visible}>
          <Files result={ok} diffStyle={diffStyle} want={want} failures={failures} retry={retry} />
        </ReviewBody>
      ) : null}
    </aside>
  );
}
