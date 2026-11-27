import type { DiffFile } from "@aftermath/contracts";
import { PatchDiff } from "@pierre/diffs/react";
import { memo, useMemo } from "react";

export type DiffStyle = "split" | "unified";

/** The terminal's monospace stack (phase 5 terminal panels), so code reads the same in both. */
const MONO_STACK = 'ui-monospace, "SF Mono", Menlo, monospace';
/** The terminal's background. */
const DIFF_BG = "#0d0d0d";

/** Lands in `@pierre/diffs`' last cascade layer: only the background and the font. */
const UNSAFE_CSS = `:host {
  --diffs-dark-bg: ${DIFF_BG};
  --diffs-light-bg: ${DIFF_BG};
  --diffs-font-family: ${MONO_STACK};
}`;

const NOTICE = "px-4 py-3 text-[12px] text-text-muted";

/** A single file's diff body. It never reads a file: only the patch the server sent. */
export const FileDiffBody = memo(function FileDiffBody({
  file,
  diffStyle,
}: {
  file: DiffFile;
  diffStyle: DiffStyle;
}) {
  // The options object is compared by reference on every render: keep it stable per style.
  const options = useMemo(
    () => ({
      diffStyle,
      themeType: "dark" as const,
      theme: "pierre-dark",
      preferredHighlighter: "shiki-js" as const,
      unsafeCSS: UNSAFE_CSS,
      // The review row already names the file.
      disableFileHeader: true,
    }),
    [diffStyle],
  );
  if (file.omitted !== undefined) {
    const a = file.additions ?? 0;
    const d = file.deletions ?? 0;
    return (
      <div data-testid="review-truncated" className={NOTICE}>
        {`Diff too large to display (+${a} −${d})`}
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
  if (file.patch === null || file.patch.length === 0) {
    return (
      <div data-testid="review-no-patch" className={NOTICE}>
        No content changes
      </div>
    );
  }
  return <PatchDiff patch={file.patch} options={options} disableWorkerPool />;
});
