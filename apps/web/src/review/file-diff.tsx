import type { DiffFile } from "@aftermath/contracts";
import { type DiffLineAnnotation, type FileDiffMetadata, getSingularPatch, type SelectedLineRange } from "@pierre/diffs";
import { FileDiff, MultiFileDiff } from "@pierre/diffs/react";
import { memo, type ReactNode, useMemo, useRef } from "react";
import { ErrorBoundary } from "@/components/error-boundary";
import { useThemeScheme } from "@/settings/theme";
import { installConsoleGuard } from "./console-guard";

installConsoleGuard();

export type DiffStyle = "split" | "unified";

export const PIERRE_THEME = "pierre-dark";
/** The diff colours for a light theme (`useThemeScheme`). */
export const PIERRE_LIGHT_THEME = "pierre-light";

/** The owner's code font (`settings/fonts.ts`), inherited into the diff's shadow root. */
const MONO_STACK = 'var(--font-code, ui-monospace, "SF Mono", Menlo, monospace)';
/** The theme's own background (the tokens reach the shadow root through inheritance). */
const DIFF_BG = "var(--bg)";

/** Lands in `@pierre/diffs`' last cascade layer: only the background and the font. */
const UNSAFE_CSS = `:host {
  --diffs-dark-bg: ${DIFF_BG};
  --diffs-light-bg: ${DIFF_BG};
  --diffs-font-family: ${MONO_STACK};
}
code:focus-visible {
  outline: 2px solid var(--text);
  outline-offset: -2px;
}
[data-utility-button] {
  background-color: var(--text);
  color: var(--bg);
}`;

/** The lines being commented on keep their colours: a bar on their numbers says which they are. */
const COMMENT_CSS = `${UNSAFE_CSS}
[data-selected-line] {
  --diffs-computed-selected-line-bg: var(--diffs-computed-diff-line-bg);
}
[data-column-number][data-selected-line] {
  box-shadow: inset 3px 0 0 var(--ring);
}
[data-line-annotation][data-selected-line], [data-gutter-buffer][data-selected-line] {
  background-color: var(--diffs-computed-decoration-bg);
}`;

const SCROLLER_LABEL = "Diff code";

const markCode = (code: HTMLElement): void => {
  if (code.tabIndex === 0) return;
  code.tabIndex = 0;
  code.setAttribute("role", "group");
  code.setAttribute("aria-label", SCROLLER_LABEL);
};

/** One observer per diff host: it marks a `code` box pierre recreates on a path that emits no post-render. */
const observers = new WeakMap<HTMLElement, MutationObserver>();

/** Every `code` box of a rendered diff (its sideways scroller) takes keyboard focus and a name. */
const markDiffScrollers = (host: HTMLElement, _instance: unknown, phase: string): void => {
  if (phase === "unmount") {
    observers.get(host)?.disconnect();
    observers.delete(host);
    return;
  }
  const root = host.shadowRoot;
  if (root === null) return;
  for (const code of root.querySelectorAll<HTMLElement>("code")) markCode(code);
  if (observers.has(host)) return;
  const observer = new MutationObserver((records) => {
    for (const record of records)
      for (const added of record.addedNodes) {
        if (!(added instanceof HTMLElement)) continue;
        if (added.localName === "code") markCode(added);
        else for (const code of added.querySelectorAll<HTMLElement>("code")) markCode(code);
      }
  });
  observer.observe(root, { childList: true, subtree: true });
  observers.set(host, observer);
};

const NOTICE = "px-4 py-3 text-[12px] text-text-muted";

const FILE_HEADER = /^diff --git /gm;
const HUNK_HEADER = /^@@ /m;
const OLD_MODE = /^old mode (\d+)$/m;
const NEW_MODE = /^new mode (\d+)$/m;
const DELETED_MODE = /^deleted file mode (\d+)$/m;
const NEW_FILE_MODE = /^new file mode (\d+)$/m;

const MODE_NAME: Record<string, string> = {
  "100644": "file",
  "100755": "executable file",
  "120000": "symlink",
  "160000": "submodule",
};
const modeName = (mode: string | undefined): string | null =>
  mode === undefined ? null : (MODE_NAME[mode] ?? null);

/** A patch with no hunk: what changed is in its header only. */
export const isHeaderOnly = (patch: string): boolean => !HUNK_HEADER.test(patch);

/** The copy for a header-only patch: rename, mode change, empty file. */
const headerOnlyCopy = (file: DiffFile, patch: string): string => {
  const oldMode = OLD_MODE.exec(patch)?.[1];
  const newMode = NEW_MODE.exec(patch)?.[1];
  if (oldMode !== undefined && newMode !== undefined) {
    const mode = `${oldMode} → ${newMode}`;
    return file.status === "renamed" ? `Renamed; file mode changed ${mode}` : `File mode changed ${mode}`;
  }
  if (file.status === "renamed") return "Renamed without content changes";
  if (file.status === "added") return "Empty file added";
  if (file.status === "deleted") return "Empty file deleted";
  return "No content changes";
};

/** "Changed from file to symlink", read from the two halves git writes for a type change. */
export const typeChangeCopy = (patch: string | null): string => {
  if (patch !== null) {
    const from = modeName(DELETED_MODE.exec(patch)?.[1] ?? OLD_MODE.exec(patch)?.[1]);
    const to = modeName(NEW_FILE_MODE.exec(patch)?.[1] ?? NEW_MODE.exec(patch)?.[1]);
    if (from !== null && to !== null) return `Changed from ${from} to ${to}`;
  }
  return "File type changed";
};

/**
 * Parses a single-file patch, or returns null when it is not exactly one file diff (pierre
 * would throw during render). Its console output is withheld by the console guard.
 */
const parseSingle = (patch: string): FileDiffMetadata | null => {
  if ((patch.match(FILE_HEADER)?.length ?? 0) > 1) return null;
  try {
    return getSingularPatch(patch);
  } catch {
    return null;
  }
};

function Unrenderable() {
  return (
    <div data-testid="review-unrenderable" className={NOTICE}>
      This diff could not be displayed
    </div>
  );
}

/**
 * Git panel part 2 §S4: line selection in a diff (`@pierre/diffs`' own drag selection). The
 * owner's range comes back as pierre gives it; `selected` shows it (null clears it).
 */
export type DiffSelection = {
  readonly selected: SelectedLineRange | null;
  readonly onSelect: (range: SelectedLineRange | null) => void;
};

/** Comments under a diff's lines (`comments/line-notes.tsx`), and a "+" on each line's number to write one. Drawn again when the object changes. */
export type DiffComments = {
  readonly annotations: DiffLineAnnotation<unknown>[];
  readonly render: (metadata: unknown) => ReactNode;
  /** The lines of the comment being written. */
  readonly selected: SelectedLineRange | null;
  readonly onAdd: (range: SelectedLineRange) => void;
};

/** The rendered diff of a parsed patch. */
function ParsedDiff({ patch, diffStyle, selection, comments, signs = false }: { patch: string; diffStyle: DiffStyle; selection?: DiffSelection; comments?: DiffComments; signs?: boolean }) {
  const parsed = useMemo(() => parseSingle(patch), [patch]);
  const scheme = useThemeScheme();
  // The callback is read through a ref, so the options object stays the same across renders.
  const onSelect = useRef(selection?.onSelect);
  onSelect.current = selection?.onSelect;
  const selectable = selection !== undefined;
  const onAdd = useRef(comments?.onAdd);
  onAdd.current = comments?.onAdd;
  const commentable = comments !== undefined;
  // The options object is compared by reference on every render: keep it stable per style and scheme.
  const options = useMemo(
    () => ({
      diffStyle,
      themeType: scheme,
      theme: scheme === "light" ? PIERRE_LIGHT_THEME : PIERRE_THEME,
      preferredHighlighter: "shiki-js" as const,
      unsafeCSS: commentable ? COMMENT_CSS : UNSAFE_CSS,
      // The review row already names the file.
      disableFileHeader: true,
      ...(signs ? { diffIndicators: "classic" as const } : {}),
      // The code scrollers live in the diff's open shadow root: each is made focusable and named
      // after every render (G18), so the keyboard can scroll them. Sideways scrolling is kept.
      onPostRender: markDiffScrollers,
      ...(selectable
        ? {
            enableLineSelection: true,
            onLineSelected: (range: SelectedLineRange | null) => onSelect.current?.(range),
          }
        : {}),
      ...(commentable
        ? {
            enableGutterUtility: true,
            onGutterUtilityClick: (range: SelectedLineRange) => onAdd.current?.(range),
          }
        : {}),
    }),
    [diffStyle, scheme, selectable, commentable, signs],
  );
  if (parsed === null) return <Unrenderable />;
  return (
    <FileDiff<unknown>
      fileDiff={parsed}
      options={options}
      selectedLines={selection?.selected ?? comments?.selected ?? null}
      disableWorkerPool
      {...(comments === undefined ? {} : { lineAnnotations: comments.annotations, renderAnnotation: (a) => comments.render(a.metadata) })}
    />
  );
}

/** Whether the file's body is a rendered diff (not a notice). */
export const rendersDiff = (f: DiffFile): boolean =>
  f.status !== "type-changed" &&
  f.omitted === undefined &&
  f.patch !== null &&
  (f.kind === "text" || f.kind === "symlink" || f.kind === "submodule") &&
  !isHeaderOnly(f.patch);

/**
 * A file whose body needs its patch (loaded or still to load): a diff, a header-only notice,
 * or a type change (its copy is read from the patch's mode lines).
 */
export const mayHaveDiff = (f: DiffFile): boolean =>
  (f.kind === "text" || f.kind === "symlink" || f.kind === "submodule") &&
  (f.omitted === undefined || f.omitted === "not-requested") &&
  !(f.omitted === undefined && f.patch === null);

/** Same file content: a refresh that changed nothing keeps the rendered diff. */
export function sameFile(a: DiffFile, b: DiffFile): boolean {
  return (
    a === b ||
    (a.path === b.path &&
      a.oldPath === b.oldPath &&
      a.status === b.status &&
      a.kind === b.kind &&
      a.additions === b.additions &&
      a.deletions === b.deletions &&
      a.patch === b.patch &&
      a.omitted === b.omitted)
  );
}

type BodyProps = {
  file: DiffFile;
  diffStyle: DiffStyle;
  selection?: DiffSelection;
  comments?: DiffComments;
  /** Marks changed lines with − and + (the Git page) instead of a bar. */
  signs?: boolean;
};
const sameBodyProps = (a: BodyProps, b: BodyProps): boolean =>
  a.diffStyle === b.diffStyle && a.signs === b.signs && sameFile(a.file, b.file) && a.comments === b.comments && a.selection?.selected === b.selection?.selected && (a.selection === undefined) === (b.selection === undefined);

/** A single file's diff body. It never reads a file: only the patch the server sent. */
export const FileDiffBody = memo(function FileDiffBody({ file, diffStyle, selection, comments, signs = false }: BodyProps) {
  if (file.status === "type-changed") {
    return (
      <div data-testid="review-type-changed" className={NOTICE}>
        {typeChangeCopy(file.patch)}
      </div>
    );
  }
  if (file.omitted === "not-requested") {
    return (
      <div data-testid="review-file-loading" className={NOTICE}>
        Loading diff…
      </div>
    );
  }
  if (file.omitted === "total-cap") {
    return (
      <div data-testid="review-truncated" className={NOTICE}>
        Not shown: the diff reached its total size limit
      </div>
    );
  }
  if (file.omitted === "file-too-large") {
    const counted = file.additions !== null && file.deletions !== null;
    return (
      <div data-testid="review-truncated" className={NOTICE}>
        {counted
          ? `Diff too large to display (+${file.additions} −${file.deletions})`
          : "Diff too large to display"}
      </div>
    );
  }
  if (file.kind === "binary") {
    return (
      // Binary content, and content behind a git filter (LFS and the like): never diffed.
      <div className={NOTICE}>
        <span data-testid="review-binary">Binary file</span>
        <span className="opacity-70"> · content not diffed (binary or filtered)</span>
      </div>
    );
  }
  if (file.kind === "too-large") {
    return (
      <div data-testid="review-too-large" className={NOTICE}>
        File too large to diff
      </div>
    );
  }
  if (file.kind === "nested-repo") {
    return (
      <div data-testid="review-nested-repo" className={NOTICE}>
        Nested repository
      </div>
    );
  }
  if (file.patch === null || isHeaderOnly(file.patch)) {
    return (
      <div data-testid="review-header-only" className={NOTICE}>
        {file.patch === null ? "No content changes" : headerOnlyCopy(file, file.patch)}
      </div>
    );
  }
  return (
    <ErrorBoundary scope="file diff" fallback={() => <Unrenderable />}>
      <ParsedDiff patch={file.patch} diffStyle={diffStyle} signs={signs} {...(selection === undefined ? {} : { selection })} {...(comments === undefined ? {} : { comments })} />
    </ErrorBoundary>
  );
}, sameBodyProps);

/**
 * Two texts of one file, diffed here (the Editor's Compare: what is on disk against the unsaved
 * buffer), with the review pane's theme and options.
 */
export function TextsDiff({ name, before, after, diffStyle = "unified" }: { name: string; before: string; after: string; diffStyle?: DiffStyle }) {
  const scheme = useThemeScheme();
  const options = useMemo(
    () => ({
      diffStyle,
      themeType: scheme,
      theme: scheme === "light" ? PIERRE_LIGHT_THEME : PIERRE_THEME,
      preferredHighlighter: "shiki-js" as const,
      unsafeCSS: UNSAFE_CSS,
      disableFileHeader: true,
      onPostRender: markDiffScrollers,
    }),
    [diffStyle, scheme],
  );
  return (
    <ErrorBoundary scope="compare diff" fallback={() => <Unrenderable />}>
      <MultiFileDiff oldFile={{ name, contents: before }} newFile={{ name, contents: after }} options={options} disableWorkerPool />
    </ErrorBoundary>
  );
}
