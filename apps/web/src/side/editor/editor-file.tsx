import { EDITOR_VIEWED, EDITOR_VIEWED_MAX_BYTES, type EditorTarget, editorTargetKey } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { HeadButton } from "@/scm/git-diff-head";
import { fileIconOf } from "@/scm/file-icon";
import { type ChangedLine, changedLinesOf } from "./changed-lines";
import { CodeView } from "./code-view";
import { CompareDialog } from "./compare-dialog";
import { activate, clearNotice, type EditorDoc, type EditorTabState, isAtHome, keepMine, reloadFile, reveal, saveFile, setShowTree, setSplit, splitDocOf } from "./editor-store";
import { languageNameOf } from "./languages";
import { ViewedFile } from "./viewed-file";

/*
 * The Editor's right side: the open files as tabs, then one file (two when split) with its path
 * over the text and the cursor, the language and the save under it.
 */

const MESSAGE_MS = 4_000;
const NO_LINES: ReadonlyArray<ChangedLine> = [];

const nameOf = (path: string): string => path.split("/").at(-1) ?? path;

export function DocTabs({
  tabId,
  s,
  onClose,
  onShowChanges,
}: {
  tabId: string;
  s: EditorTabState;
  onClose: (path: string) => void;
  /** Null: the open file has no changes to show. */
  onShowChanges: (() => void) | null;
}) {
  const split = splitDocOf(s) !== null;
  return (
    <div className="flex h-9.5 shrink-0 items-stretch border-b border-sidebar-line bg-surface">
      {s.showTree ? null : (
        <span className="flex shrink-0 items-center border-r border-sidebar-line pr-1.5 pl-3">
          <HeadButton icon="sidebar" label="Show files" size="icon-xs" className="relative z-10 text-s3-muted" data-testid="editor-toggle-tree" onClick={() => setShowTree(tabId, true)} />
        </span>
      )}
      <nav aria-label="Open files" className="flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden [scrollbar-width:none]" data-testid="editor-doc-tabs">
        {s.docs.map((d) => {
          const selected = d.path === s.active;
          return (
            <div
              key={d.path}
              className={cn(
                "group relative flex shrink-0 items-center gap-1 border-r border-sidebar-line pr-2 pl-3.5 text-ui-base",
                selected ? "bg-bg text-text before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-text" : "text-s3-muted hover:text-text",
              )}
            >
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                title={d.path}
                data-testid="editor-doc-tab"
                data-path={d.path}
                data-dirty={d.dirty}
                className="flex h-full items-center gap-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                onClick={() => activate(tabId, d.path)}
                onAuxClick={(e) => {
                  if (e.button === 1) onClose(d.path);
                }}
              >
                <Icon name={fileIconOf(d.path)} size="sm" className="shrink-0 text-s3-muted" />
                <span className="max-w-48 truncate">{nameOf(d.path)}</span>
              </button>
              {/* An unsaved file's dot stands where its close is, and gives way to it. */}
              <span className="relative inline-flex size-6 items-center justify-center">
                {d.dirty ? (
                  <span
                    data-testid="editor-doc-dirty"
                    className="absolute size-2 rounded-full bg-text group-focus-within:opacity-0 group-hover:opacity-0"
                    aria-label="Unsaved changes"
                    role="img"
                  />
                ) : null}
                <Button
                  type="button"
                  variant="quiet"
                  size="icon-xs"
                  aria-label={`Close ${nameOf(d.path)}`}
                  className={cn("text-s3-muted", d.dirty && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100")}
                  onClick={() => onClose(d.path)}
                >
                  <Icon name="close" size="sm" />
                </Button>
              </span>
            </div>
          );
        })}
      </nav>
      <span className="flex shrink-0 items-center gap-0.5 px-2">
        <HeadButton
          icon="diff"
          label={onShowChanges === null ? "Show changes: none in this file" : "Show changes"}
          size="icon-xs"
          className="text-s3-muted"
          data-testid="editor-show-changes"
          disabled={onShowChanges === null}
          onClick={() => onShowChanges?.()}
        />
        <HeadButton
          icon="splitRight"
          label={s.docs.length < 2 ? "Split: open another file first" : split ? "Close the split" : "Split"}
          size="icon-xs"
          className="text-s3-muted"
          data-testid="editor-split"
          aria-pressed={split}
          disabled={s.docs.length < 2}
          onClick={() => setSplit(tabId, split ? null : (s.docs.findLast((d) => d.path !== s.active)?.path ?? null))}
        />
      </span>
    </div>
  );
}

function ConflictBar({ tabId, doc, onCompare }: { tabId: string; doc: EditorDoc; onCompare: () => void }) {
  if (doc.conflict === null) return null;
  return (
    <div
      role="alert"
      data-testid="editor-conflict-bar"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-status-warning-border bg-status-warning-bg px-3 py-2 text-ui-base text-text"
    >
      <Icon name="warning" size="sm" className="text-status-warning" />
      <span className="mr-auto">{doc.conflict.etag === null ? "Deleted on disk" : "Changed on disk"}</span>
      <Button size="xs" variant="secondary" data-testid="editor-conflict-reload" onClick={() => void reloadFile(tabId, doc.path, "Reloaded from disk")} disabled={doc.conflict.etag === null}>
        Reload
      </Button>
      <Button size="xs" variant="secondary" data-testid="editor-conflict-keep" onClick={() => keepMine(tabId, doc.path)}>
        Keep mine
      </Button>
      <Button size="xs" variant="secondary" data-testid="editor-conflict-compare" onClick={onCompare}>
        Compare
      </Button>
    </div>
  );
}

/**
 * The lines of the file on disk that are not in the last commit, read again when the file is saved
 * or its mark changes. Only in the thread's own checkout (the diff is a thread's), and not for a
 * new file, all of which is new.
 */
function useChangedLines(s: EditorTabState, doc: EditorDoc): ReadonlyArray<ChangedLine> {
  const [lines, setLines] = useState(NO_LINES);
  const mark = s.marks.get(doc.path);
  const threadId = isAtHome(s) && (mark === "modified" || mark === "renamed") ? s.threadId : null;
  const { path, etag } = doc;
  useEffect(() => {
    if (threadId === null) return setLines(NO_LINES);
    let live = true;
    void call((c) => c.GetDiff({ threadId, base: "head", paths: [path] })).then((r) => {
      if (!live) return;
      const patch = r.ok && r.value.state === "ok" ? r.value.files.find((f) => f.path === path)?.patch : null;
      setLines(patch == null ? NO_LINES : changedLinesOf(patch));
    });
    return () => {
      live = false;
    };
  }, [threadId, path, etag]);
  return lines;
}

function TextFile({ tabId, doc, target, s }: { tabId: string; doc: EditorDoc; target: EditorTarget | null; s: EditorTabState }) {
  const [comparing, setComparing] = useState(false);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const changed = useChangedLines(s, doc);
  useEffect(() => {
    if (doc.notice === null) return;
    const t = window.setTimeout(() => clearNotice(tabId, doc.path), MESSAGE_MS);
    return () => window.clearTimeout(t);
  }, [doc.notice, tabId, doc.path]);
  return (
    <>
      <ConflictBar tabId={tabId} doc={doc} onCompare={() => setComparing(true)} />
      <div className="min-h-0 flex-1">
        <CodeView
          key={`${target === null ? "" : editorTargetKey(target)}:${doc.path}`}
          tabId={tabId}
          doc={doc}
          changed={changed}
          onCursor={(line, column) => setCursor((c) => (c.line === line && c.column === column ? c : { line, column }))}
          onSave={() => void saveFile(tabId, doc.path)}
        />
      </div>
      <div data-testid="editor-status" className="flex h-7.5 shrink-0 items-center gap-4 border-t border-sidebar-line px-4 text-ui-sm whitespace-nowrap text-s3-muted">
        <span className="tabular-nums">{`Ln ${cursor.line}, Col ${cursor.column}`}</span>
        <span className="truncate">{languageNameOf(doc.path)}</span>
        <span className="flex-1" />
        {doc.notice !== null ? (
          <span role="status" data-testid="editor-notice" className="truncate">
            {doc.notice}
          </span>
        ) : doc.saving ? (
          <span>Saving…</span>
        ) : doc.dirty ? (
          <span>Unsaved · ⌘S</span>
        ) : null}
      </div>
      <CompareDialog tabId={tabId} doc={doc} open={comparing} onOpenChange={setComparing} />
    </>
  );
}

/** One open file, whatever it is: its path, then its text, or why it is not shown. */
export function DocPane({ tabId, doc, s, className }: { tabId: string; doc: EditorDoc; s: EditorTabState; className?: string }) {
  return (
    <section data-testid="editor-pane" data-path={doc.path} aria-label={doc.path} className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}>
      <div data-testid="editor-path" title={doc.path} className="flex h-7.5 shrink-0 items-center gap-1.5 overflow-hidden px-4 text-ui-sm whitespace-nowrap text-s3-muted">
        {doc.path.split("/").map((part, i, parts) => (
          <span key={parts.slice(0, i + 1).join("/")} className="flex items-center gap-1.5">
            {i === 0 ? null : <Icon name="chevronRight" size="sm" className="size-3" />}
            {part}
          </span>
        ))}
      </div>
      {doc.kind === "loading" ? (
        <div className="flex items-center gap-2 p-4 text-ui-sm text-s3-muted">
          <Spinner className="size-icon-sm" />
          Opening…
        </div>
      ) : doc.kind === "error" ? (
        <div className="p-4 text-ui-sm text-status-danger" role="alert">
          {doc.error}
        </div>
      ) : s.target !== null && EDITOR_VIEWED.test(doc.path) && doc.size <= EDITOR_VIEWED_MAX_BYTES ? (
        // Some PDFs are all text to look at: never edited as such.
        <ViewedFile key={doc.path} projectId={s.projectId} target={s.target} path={doc.path} at={`${doc.etag} ${doc.size}`} />
      ) : doc.kind === "text" ? (
        <TextFile key={doc.path} tabId={tabId} doc={doc} target={s.target} s={s} />
      ) : (
        <EmptyState
          data-testid="editor-readonly-file"
          icon={doc.kind === "binary" ? "file" : "fileLock"}
          title={doc.kind === "binary" ? "Binary file" : "Too large to edit here"}
          {...(s.target?.kind === "thread"
            ? {}
            : {
                description: "It opens read-only in its own app.",
                action: (
                  <Button size="sm" variant="secondary" onClick={() => void reveal(tabId, doc.path, "open")}>
                    <Icon name="external" />
                    Open externally
                  </Button>
                ),
              })}
        />
      )}
    </section>
  );
}
