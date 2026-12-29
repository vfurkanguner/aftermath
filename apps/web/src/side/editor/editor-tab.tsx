import { type EditorTarget, type EditorTargetInfo, editorTargetKey } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useProject } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { HeadButton } from "@/scm/git-diff-head";
import { GitRowMenu } from "@/scm/git-row-menu";
import { openChangesOf } from "../changes/open-changes";
import type { SideTab } from "../side-tabs-store";
import { DocPane, DocTabs } from "./editor-file";
import {
  clearMessage,
  closeFile,
  deleteEntry,
  dirtyUnder,
  type EditorTabState,
  ensureEditorTab,
  isAtHome,
  loadTargets,
  pollStatus,
  refreshTree,
  runningTarget,
  saveFile,
  setCloseAsk,
  setPane,
  setQuickOpen,
  setShowTree,
  setTarget,
  splitDocOf,
  startNew,
  useEditorTab,
} from "./editor-store";
import { useThreadPlace } from "@/chat/thread-place";
import { closeTabText, deleteText } from "./editor-view";
import { FileTree } from "./file-tree";
import { confirmCloseEditorTab, installEditorTabCleanup } from "./open-in-editor";
import { ProjectSearch } from "./project-search";
import { QuickOpen } from "./quick-open";

/*
 * The side panel's Editor tab (2026-12-10, "a simple IDE on the right side, for when it's needed"):
 * one checkout of the chat's project (the chat's worktree, else the project root; the picker
 * switches to another worktree), a file tree or project search on the left, open files as tabs on
 * the right (CodeMirror; `editor-file.tsx`), one or two at a time, ⌘S save, ⌘P quick open, ⌘⇧F
 * search. No LSP, no completion.
 *
 * A card worktree whose agent runs is read-only here (the server refuses the write; the bar says
 * why). A file changed on disk reloads when clean; when dirty, the conflict bar offers Reload,
 * Keep mine and Compare.
 */

export const EDITOR_KIND_TITLE = "Editor";

const MESSAGE_MS = 4_000;

type Confirm =
  | { readonly kind: "close"; readonly path: string }
  | { readonly kind: "target"; readonly target: EditorTarget }
  | { readonly kind: "delete"; readonly path: string; readonly name: string };

const nameOf = (path: string): string => path.split("/").at(-1) ?? path;

function TargetPicker({ tabId, s, onPick }: { tabId: string; s: EditorTabState; onPick: (target: EditorTarget) => void }) {
  const project = useProject(s.projectId)?.name ?? "Project";
  const value = s.target === null ? "" : editorTargetKey(s.target);
  const place = useThreadPlace(s.threadId);
  const labelOf = (t: EditorTargetInfo) => (t.target.kind === "project" ? project : t.target.kind === "thread" ? `${project} on ${place?.name ?? "another machine"}` : t.label);
  const current = s.targets.find((t) => editorTargetKey(t.target) === value);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // The list is read again when opened (a card started or finished meanwhile).
        if (open) void loadTargets(tabId, false);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="row" data-testid="editor-target-picker" title="Which checkout to edit" className="relative z-10 -ml-2 min-w-0 shrink gap-1.5 text-ui-base font-semibold">
          <span className="truncate">{current === undefined ? project : labelOf(current)}</span>
          <Icon name="chevronDown" size="sm" className="shrink-0 text-s3-muted" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-80 min-w-56">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(key) => {
            const t = s.targets.find((x) => editorTargetKey(x.target) === key);
            if (t !== undefined) onPick(t.target);
          }}
        >
          {s.targets.map((t) => (
            <DropdownMenuRadioItem key={editorTargetKey(t.target)} value={editorTargetKey(t.target)} data-testid="editor-target-option">
              <span className="truncate">{t.running ? `${labelOf(t)} (agent running)` : labelOf(t)}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The line over the files: which checkout, then search, a new file and the rest. */
function FilesHead({ tabId, s, readOnly, onPick, onSearch }: { tabId: string; s: EditorTabState; readOnly: string | null; onPick: (target: EditorTarget) => void; onSearch: () => void }) {
  const searching = s.pane === "search";
  return (
    <div role="toolbar" aria-label="Files" className="flex h-9.5 shrink-0 items-center border-b border-sidebar-line pr-2 pl-3.5">
      <TargetPicker tabId={tabId} s={s} onPick={onPick} />
      <span className="flex-1" />
      <HeadButton
        icon="search"
        label={searching ? "Back to the files" : "Search in files  ⌘⇧F"}
        size="icon-xs"
        className="size-6 text-s3-muted"
        data-testid="editor-search-button"
        aria-pressed={searching}
        onClick={() => (searching ? setPane(tabId, "files") : onSearch())}
      />
      <HeadButton icon="add" label="New file" size="icon-xs" className="size-6 text-s3-muted" data-testid="editor-new-file" disabled={readOnly !== null} onClick={() => startNew(tabId, "file")} />
      <GitRowMenu label="More" data-testid="editor-more">
        <DropdownMenuItem data-testid="editor-quick-open-button" onSelect={() => setQuickOpen(tabId, true)}>
          <Icon name="file" size="sm" />
          Open file…
          <DropdownMenuShortcut>⌘P</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={readOnly !== null} onSelect={() => startNew(tabId, "dir")}>
          <Icon name="folderAdd" size="sm" />
          New folder
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void refreshTree(tabId)}>
          <Icon name="reload" size="sm" />
          Refresh
        </DropdownMenuItem>
        {s.active === null ? null : (
          <DropdownMenuItem data-testid="editor-hide-tree" onSelect={() => setShowTree(tabId, false)}>
            <Icon name="sidebar" size="sm" />
            Hide files
          </DropdownMenuItem>
        )}
      </GitRowMenu>
    </div>
  );
}

function Editor({ tabId, s }: { tabId: string; s: EditorTabState }) {
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [searchFocus, setSearchFocus] = useState(0);
  const running = runningTarget(s);
  const readOnly = running === null ? null : "An agent is running on this card — stop it to edit";
  const doc = s.docs.find((d) => d.path === s.active) ?? null;

  const there = s.target?.kind === "thread";
  const beside = splitDocOf(s);
  // The Changes tab shows the thread's own checkout, so only from there.
  const showChanges = doc !== null && s.threadId !== null && isAtHome(s) && s.marks.has(doc.path) ? () => openChangesOf(s.threadId!, doc.path) : null;

  useEffect(() => pollStatus(tabId), [tabId]);
  useEffect(() => {
    const onFocus = () => {
      void refreshTree(tabId);
      void loadTargets(tabId, false);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [tabId]);
  useEffect(() => {
    if (s.message === null) return;
    const t = window.setTimeout(() => clearMessage(tabId), MESSAGE_MS);
    return () => window.clearTimeout(t);
  }, [s.message, tabId]);

  const askClose = (path: string) => {
    if (s.docs.find((d) => d.path === path)?.dirty === true) setConfirm({ kind: "close", path });
    else closeFile(tabId, path);
  };
  const pickTarget = (target: EditorTarget) => {
    if (s.target !== null && editorTargetKey(target) === editorTargetKey(s.target)) return;
    if (s.docs.some((d) => d.dirty)) setConfirm({ kind: "target", target });
    else setTarget(tabId, target);
  };
  const openSearch = () => {
    setPane(tabId, "search");
    setSearchFocus((n) => n + 1);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "p" && !e.shiftKey) {
      e.preventDefault();
      setQuickOpen(tabId, true);
    } else if (key === "f" && e.shiftKey) {
      e.preventDefault();
      openSearch();
    } else if (key === "s" && !e.shiftKey && doc !== null) {
      // ⌘S outside the code view (the tree, the tabs) saves the open file too.
      e.preventDefault();
      void saveFile(tabId, doc.path);
    }
  };

  return (
    <div data-testid="editor-tab" className="-ml-4 flex h-full min-h-0 flex-col @container" onKeyDown={onKeyDown}>
      {readOnly !== null ? (
        <div data-testid="editor-readonly-bar" role="status" className="flex shrink-0 items-center gap-2 border-b border-border bg-status-running-bg px-3 py-1.5 text-ui-sm text-text">
          <Icon name="lock" size="sm" className="text-status-running" />
          {readOnly}
        </div>
      ) : null}
      {s.loadError !== null ? (
        <div role="alert" className="shrink-0 px-3 py-2 text-ui-sm text-status-danger">
          {s.loadError}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        {s.showTree ? (
          <div className={cn("flex min-h-0 flex-col", doc === null ? "w-full" : "w-53 shrink-0 border-r border-sidebar-line @max-lg:w-40")}>
            <FilesHead tabId={tabId} s={s} readOnly={readOnly} onPick={pickTarget} onSearch={openSearch} />
            {s.pane === "files" ? (
              <FileTree tabId={tabId} s={s} readOnly={readOnly} onDelete={(path) => setConfirm({ kind: "delete", path, name: nameOf(path) })} />
            ) : (
              <ProjectSearch tabId={tabId} s={s} focusSeq={searchFocus} />
            )}
          </div>
        ) : null}
        {doc !== null ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DocTabs tabId={tabId} s={s} onClose={askClose} onShowChanges={showChanges} />
            <div className="flex min-h-0 flex-1 flex-col @2xl:flex-row">
              <DocPane tabId={tabId} doc={doc} s={s} />
              {beside === null ? null : <DocPane tabId={tabId} doc={beside} s={s} className="border-t border-sidebar-line @2xl:border-t-0 @2xl:border-l" />}
            </div>
          </div>
        ) : !s.showTree ? (
          <EmptyState
            className="flex-1"
            icon="code"
            title="No file open"
            description="Open one from the files, or with ⌘P."
            action={
              <Button size="sm" variant="secondary" onClick={() => setShowTree(tabId, true)}>
                Show files
              </Button>
            }
          />
        ) : null}
      </div>
      {s.message !== null ? (
        <div
          role={s.message.tone === "danger" ? "alert" : "status"}
          data-testid="editor-message"
          className={cn("shrink-0 border-t border-border px-3 py-1.5 text-ui-sm", s.message.tone === "danger" ? "text-status-danger" : "text-text-muted")}
        >
          {s.message.text}
        </div>
      ) : null}
      <QuickOpen tabId={tabId} open={s.quickOpen} />
      <ConfirmDialog
        open={confirm !== null}
        testId="editor-confirm"
        title={confirm?.kind === "delete" ? (there ? `Delete “${confirm.name}”?` : `Move “${confirm.name}” to the Trash?`) : "Discard unsaved changes?"}
        description={
          confirm?.kind === "close"
            ? `${nameOf(confirm.path)} has changes that are not saved.`
            : confirm?.kind === "target"
              ? "Open files close when you switch checkouts, and their unsaved changes are lost."
              : confirm?.kind === "delete"
                ? deleteText(dirtyUnder(s.docs, confirm.path).length, there)
                : ""
        }
        confirmLabel={confirm?.kind === "delete" ? (there ? "Delete" : "Move to Trash") : "Discard"}
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const c = confirm;
          setConfirm(null);
          if (c === null) return;
          if (c.kind === "close") closeFile(tabId, c.path);
          else if (c.kind === "target") setTarget(tabId, c.target);
          else void deleteEntry(tabId, c.path);
        }}
      />
      <ConfirmDialog
        open={s.closeAsk !== null}
        testId="editor-close-tab-confirm"
        title="Close the Editor?"
        description={closeTabText(s.docs.filter((d) => d.dirty).length)}
        confirmLabel="Discard"
        danger
        onCancel={() => setCloseAsk(tabId, null)}
        onConfirm={() => confirmCloseEditorTab(tabId)}
      />
    </div>
  );
}

export function EditorTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  installEditorTabCleanup();
  ensureEditorTab(tab.id, chat.projectId, chat.threadId);
  const s = useEditorTab(tab.id);
  if (s === undefined) return null;
  if (s.target === null) {
    return s.loadError !== null ? (
      <EmptyState icon="folderMissing" title="The checkout could not be opened" description={s.loadError} />
    ) : (
      <div className="flex items-center gap-2 p-4 text-ui-sm text-text-muted">
        <Spinner className="size-icon-sm" />
        Opening the checkout…
      </div>
    );
  }
  return <Editor tabId={tab.id} s={s} />;
}
