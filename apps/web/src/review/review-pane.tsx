import type { DiffBase, DiffFile, DiffResult } from "@aftermath/contracts";
import { disposeHighlighter, Virtualizer } from "@pierre/diffs";
import { VirtualizerContext } from "@pierre/diffs/react";
import { ChevronRightIcon, RefreshCwIcon, XIcon } from "lucide-react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DiffCounts } from "@/chat/chat-header";
import { type DiffError, useDiff } from "@/data/diff";
import { cn } from "@/lib/utils";
import { type DiffStyle, FileDiffBody } from "./file-diff";

/*
 * The review pane: the thread's working tree against its base, one collapsible row per file.
 * Only the files within one viewport height of the visible area mount a diff (an
 * IntersectionObserver with a 100% root margin); the rest are fixed-height placeholders, and a
 * diff that scrolls out is unmounted again. Inside a mounted diff, `@pierre/diffs`' own
 * Virtualizer windows the lines, so one long file never mounts all of its rows. Unmounting the
 * pane disposes the observer, the virtualizer and (once no pane is left) the highlighter.
 */

const DIFF_STYLE_KEY = "aftermath.review.diffStyle";
const DEFAULT_DIFF_STYLE: DiffStyle = "split";
/** Files start expanded until their summed patch bytes reach this; later ones start collapsed. */
const EXPANDED_PATCH_BYTES = 200 * 1024;
/** `@pierre/diffs`' row height, for a placeholder's estimated height. */
const LINE_HEIGHT_PX = 20;
/** Rows a hunk adds beyond its changed lines (its separator and some context), for the estimate. */
const HUNK_EXTRA_ROWS = 3;
/** Mount the diffs within one viewport height above and below the visible area. */
const NEAR_VIEWPORT_MARGIN = "100% 0px";
/** The shared highlighter is kept this long after the last pane closes, for a quick reopen. */
const HIGHLIGHTER_DISPOSE_AFTER_MS = 30_000;
const SHA_SHOWN = 7;

const readDiffStyle = (): DiffStyle => {
  try {
    const v = window.localStorage.getItem(DIFF_STYLE_KEY);
    return v === "unified" || v === "split" ? v : DEFAULT_DIFF_STYLE;
  } catch {
    return DEFAULT_DIFF_STYLE;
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
// last pane closes, so a closed review holds no grammars.
let openPanes = 0;
let disposeTimer: ReturnType<typeof setTimeout> | null = null;
const paneOpened = (): void => {
  openPanes += 1;
  if (disposeTimer !== null) clearTimeout(disposeTimer);
  disposeTimer = null;
};
const paneClosed = (): void => {
  openPanes -= 1;
  if (openPanes > 0) return;
  disposeTimer = setTimeout(() => {
    disposeTimer = null;
    if (openPanes === 0) void disposeHighlighter();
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

const baseLabel = (base: DiffBase): string =>
  base.sha === null ? "Changes (no commits yet)" : `Changes vs HEAD @${base.sha.slice(0, SHA_SHOWN)}`;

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

/** UTF-8 byte length without allocating. */
const utf8Bytes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i += 1;
    } else n += 3;
  }
  return n;
};

/** Paths of the files that start expanded: in order, until the bytes before one reach the cap. */
const initiallyExpanded = (files: readonly DiffFile[]): Set<string> => {
  const open = new Set<string>();
  let bytes = 0;
  for (const f of files) {
    if (bytes >= EXPANDED_PATCH_BYTES) break;
    open.add(f.path);
    if (f.patch !== null) bytes += utf8Bytes(f.patch);
  }
  return open;
};

const countOf = (s: string, needle: string): number => {
  let n = 0;
  for (let i = s.indexOf(needle); i !== -1; i = s.indexOf(needle, i + needle.length)) n += 1;
  return n;
};

/** `(additions + deletions + 3 × hunks) × 20px`, capped by the patch's line count. */
const estimateHeight = (file: DiffFile): number => {
  const patch = file.patch ?? "";
  const lines = countOf(patch, "\n") + 1;
  const hunks = countOf(patch, "\n@@") + (patch.startsWith("@@") ? 1 : 0);
  const changed = (file.additions ?? lines) + (file.deletions ?? 0) + HUNK_EXTRA_ROWS * hunks;
  return Math.min(changed, lines) * LINE_HEIGHT_PX;
};

/** The pane's observer: registers an element and its near/far callback. */
type Observe = (el: Element, onChange: (near: boolean) => void) => () => void;
const ObserveContext = createContext<Observe | null>(null);

/** Whether a patch-carrying file's diff mounts now: text-like kinds with a patch, not omitted. */
const hasDiff = (f: DiffFile): boolean =>
  f.patch !== null &&
  f.omitted === undefined &&
  (f.kind === "text" || f.kind === "symlink" || f.kind === "submodule");

/** A file's diff, mounted only while near the viewport; a sized placeholder otherwise. */
function LazyDiff({ file, diffStyle }: { file: DiffFile; diffStyle: DiffStyle }) {
  const observe = useContext(ObserveContext);
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const measured = useRef<number | null>(null);
  const estimate = useMemo(() => estimateHeight(file), [file]);
  useEffect(() => {
    const el = ref.current;
    if (el === null || observe === null) return;
    return observe(el, (isNear) => {
      // Keep the height the diff had, so swapping it out does not move what is on screen.
      if (!isNear) measured.current = el.getBoundingClientRect().height;
      setNear(isNear);
    });
  }, [observe]);
  return (
    <div
      ref={ref}
      data-testid="review-file-body"
      data-mounted={near ? "true" : "false"}
      style={near ? undefined : { height: measured.current ?? estimate }}
    >
      {near ? <FileDiffBody file={file} diffStyle={diffStyle} /> : null}
    </div>
  );
}

const FileRow = memo(function FileRow({
  file,
  expanded,
  onToggle,
  diffStyle,
}: {
  file: DiffFile;
  expanded: boolean;
  onToggle: (path: string) => void;
  diffStyle: DiffStyle;
}) {
  const name = file.oldPath !== undefined ? `${file.oldPath} → ${file.path}` : file.path;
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
        <ChevronRightIcon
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
        <span className="min-w-0 flex-1 truncate font-mono text-text" title={name}>
          {name}
        </span>
        {counted ? (
          <DiffCounts additions={file.additions ?? 0} deletions={file.deletions ?? 0} />
        ) : null}
      </button>
      {expanded ? (
        hasDiff(file) ? (
          <LazyDiff file={file} diffStyle={diffStyle} />
        ) : (
          <FileDiffBody file={file} diffStyle={diffStyle} />
        )
      ) : null}
    </section>
  );
});

function FileList({ result, diffStyle }: { result: Extract<DiffResult, { state: "ok" }>; diffStyle: DiffStyle }) {
  const defaults = useMemo(() => initiallyExpanded(result.files), [result.files]);
  // The viewer's own toggles, by path: they survive a refresh of the same file.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const onToggle = useCallback(
    (path: string) =>
      setToggled((prev) => {
        const next = new Map(prev);
        next.set(path, !(prev.get(path) ?? defaults.has(path)));
        return next;
      }),
    [defaults],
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

/** The scroll area: owns the near-viewport observer and `@pierre/diffs`' line virtualizer. */
function ReviewBody({ result, diffStyle }: { result: Extract<DiffResult, { state: "ok" }>; diffStyle: DiffStyle }) {
  const [virtualizer] = useState(() => new Virtualizer());
  const [observe, setObserve] = useState<Observe | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = rootRef.current;
    const content = contentRef.current;
    if (root === null || content === null) return;
    virtualizer.setup(root, content);
    const callbacks = new Map<Element, (near: boolean) => void>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    setObserve(() => (el: Element, onChange: (near: boolean) => void) => {
      callbacks.set(el, onChange);
      io.observe(el);
      return () => {
        io.unobserve(el);
        callbacks.delete(el);
      };
    });
    return () => {
      io.disconnect();
      callbacks.clear();
      virtualizer.cleanUp();
    };
  }, [virtualizer]);
  return (
    <div ref={rootRef} data-testid="review-scroll" className="min-h-0 flex-1 overflow-y-auto">
      <div ref={contentRef}>
        <VirtualizerContext.Provider value={virtualizer}>
          <ObserveContext.Provider value={observe}>
            {observe !== null ? <FileList result={result} diffStyle={diffStyle} /> : null}
          </ObserveContext.Provider>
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

export function ReviewPane({
  threadId,
  projectId,
  onClose,
}: {
  threadId: string;
  projectId: string;
  /** Closes the pane; its button shows only while the pane overlays a narrow panel. */
  onClose?: () => void;
}) {
  const { result, loading, error, refresh } = useDiff(threadId, projectId, true);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>(readDiffStyle);
  useEffect(() => {
    paneOpened();
    return paneClosed;
  }, []);
  const pick = (style: DiffStyle): void => {
    setDiffStyle(style);
    writeDiffStyle(style);
  };
  const state = result === null ? (error !== null ? "failed" : "loading") : result.state;
  const stale = result !== null && error !== null;
  const ok = result?.state === "ok" ? result : null;

  return (
    <aside
      data-testid="review-pane"
      data-state={state}
      data-stale={stale ? "true" : "false"}
      data-loading={loading ? "true" : "false"}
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
                onClick={() => pick(s)}
                className={cn(
                  "h-5 rounded-sm px-2 capitalize",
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
            onClick={refresh}
            className={HEADER_BUTTON}
          >
            <RefreshCwIcon aria-hidden className={cn("size-3.5", loading && "animate-spin")} />
          </button>
          {onClose !== undefined ? (
            <button
              type="button"
              data-testid="review-close"
              aria-label="Close review"
              onClick={onClose}
              className={cn(HEADER_BUTTON, "@min-[720px]/panel:hidden")}
            >
              <XIcon aria-hidden className="size-3.5" />
            </button>
          ) : null}
        </div>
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
        <ReviewBody result={ok} diffStyle={diffStyle} />
      ) : null}
    </aside>
  );
}
