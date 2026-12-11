import { type EditorTarget, editorTargetKey } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ActiveChat } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { SideTab } from "../side-tabs-store";
import { CodeView } from "./code-view";
import { CompareDialog } from "./compare-dialog";
import {
  activate,
  clearMessage,
  clearNotice,
  closeFile,
  deleteEntry,
  dirtyUnder,
  type EditorDoc,
  type EditorTabState,
  ensureEditorTab,
  keepMine,
  loadTargets,
  pollStatus,
  refreshTree,
  reloadFile,
  reveal,
  runningTarget,
  saveFile,
  setCloseAsk,
  setPane,
  setQuickOpen,
  setShowTree,
  setTarget,
  useEditorTab,
} from "./editor-store";
import { closeTabText, deleteText } from "./editor-view";
import { FileTree } from "./file-tree";
import { confirmCloseEditorTab, installEditorTabCleanup } from "./open-in-editor";
import { ProjectSearch } from "./project-search";
import { QuickOpen } from "./quick-open";

/*
 * The side panel's Editor tab (2026-12-10, "a simple IDE on the right side, for when it's needed"):
 * one checkout of the chat's project (the chat's worktree, else the project root; the picker
 * switches to another worktree), a file tree or project search on the left, open files as tabs on
 * the right (CodeMirror), ⌘S save, ⌘P quick open, ⌘⇧F search. No LSP, no completion.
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

function DocTabs({ tabId, s, onClose }: { tabId: string; s: EditorTabState; onClose: (path: string) => void }) {
  if (s.docs.length === 0) return null;
  return (
    <nav aria-label="Open files" className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-border" data-testid="editor-doc-tabs">
      {s.docs.map((d) => {
        const selected = d.path === s.active;
        return (
          <div
            key={d.path}
            className={cn(
              "group flex shrink-0 items-center gap-1 border-r border-border pr-1 pl-3 text-ui-base",
              selected ? "bg-bg text-text" : "bg-surface text-text-muted hover:text-text",
            )}
          >
            <button
              type="button"
              aria-current={selected ? "true" : undefined}
              title={d.path}
              data-testid="editor-doc-tab"
              data-path={d.path}
              data-dirty={d.dirty}
              className="flex h-full items-center gap-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              onClick={() => activate(tabId, d.path)}
              onAuxClick={(e) => {
                if (e.button === 1) onClose(d.path);
              }}
            >
              <span className="max-w-48 truncate">{nameOf(d.path)}</span>
              {d.dirty ? <span data-testid="editor-doc-dirty" className="size-2 rounded-full bg-text" aria-label="Unsaved changes" role="img" /> : null}
            </button>
            <button
              type="button"
              aria-label={`Close ${nameOf(d.path)}`}
              className="flex size-6 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
              onClick={() => onClose(d.path)}
            >
              <Icon name="close" size="sm" />
            </button>
          </div>
        );
      })}
    </nav>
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

function DocBody({ tabId, doc, s }: { tabId: string; doc: EditorDoc; s: EditorTabState }) {
  const [comparing, setComparing] = useState(false);
  useEffect(() => {
    if (doc.notice === null) return;
    const t = window.setTimeout(() => clearNotice(tabId, doc.path), MESSAGE_MS);
    return () => window.clearTimeout(t);
  }, [doc.notice, tabId, doc.path]);
  if (doc.kind === "loading") {
    return (
      <div className="flex items-center gap-2 p-4 text-ui-sm text-text-muted">
        <Spinner className="size-icon-sm" />
        Opening…
      </div>
    );
  }
  if (doc.kind === "error") return <div className="p-4 text-ui-sm text-status-danger" role="alert">{doc.error}</div>;
  if (doc.kind === "binary" || doc.kind === "too-large") {
    return (
      <EmptyState
        data-testid="editor-readonly-file"
        icon={doc.kind === "binary" ? "file" : "fileLock"}
        title={doc.kind === "binary" ? "Binary file" : "Too large to edit here"}
        description="It opens read-only in its own app."
        action={
          <Button size="sm" variant="secondary" onClick={() => void reveal(tabId, doc.path, "open")}>
            <Icon name="external" />
            Open externally
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ConflictBar tabId={tabId} doc={doc} onCompare={() => setComparing(true)} />
      {doc.notice !== null ? (
        <div role="status" data-testid="editor-notice" className="shrink-0 border-b border-border px-3 py-1 text-ui-sm text-text-muted">
          {doc.notice}
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        <CodeView key={`${s.target === null ? "" : editorTargetKey(s.target)}:${doc.path}`} tabId={tabId} doc={doc} onSave={() => void saveFile(tabId, doc.path)} />
      </div>
      <CompareDialog tabId={tabId} doc={doc} open={comparing} onOpenChange={setComparing} />
    </div>
  );
}

function TargetPicker({ tabId, s, onPick }: { tabId: string; s: EditorTabState; onPick: (target: EditorTarget) => void }) {
  const value = s.target === null ? "" : editorTargetKey(s.target);
  return (
    <Select
      value={value}
      onValueChange={(key) => {
        const t = s.targets.find((x) => editorTargetKey(x.target) === key);
        if (t !== undefined) onPick(t.target);
      }}
      onOpenChange={(open) => {
        // The list is read again when opened (a card started or finished meanwhile).
        if (open) void loadTargets(tabId, false);
      }}
    >
      <SelectTrigger size="sm" aria-label="Checkout" data-testid="editor-target-picker" className="min-w-0 max-w-56">
        <Icon name={s.target?.kind === "worktree" ? "worktree" : "folder"} size="sm" />
        <SelectValue placeholder="Checkout" />
      </SelectTrigger>
      <SelectContent>
        {s.targets.map((t) => (
          <SelectItem key={editorTargetKey(t.target)} value={editorTargetKey(t.target)} data-testid="editor-target-option">
            {t.running ? `${t.label} (agent running)` : t.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function ShortcutTip({ label, keys, children }: { label: string; keys: readonly string[]; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>
        <span className="flex items-center gap-2">
          {label}
          {keys.length > 0 ? (
            <KbdGroup>
              {keys.map((k) => (
                <Kbd key={k}>{k}</Kbd>
              ))}
            </KbdGroup>
          ) : null}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

function Editor({ tabId, s }: { tabId: string; s: EditorTabState }) {
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [searchFocus, setSearchFocus] = useState(0);
  const running = runningTarget(s);
  const readOnly = running === null ? null : "An agent is running on this card — stop it to edit";
  const doc = s.docs.find((d) => d.path === s.active) ?? null;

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
    <div data-testid="editor-tab" className="flex h-full min-h-0 flex-col @container" onKeyDown={onKeyDown}>
      <Toolbar aria-label="Editor" className="border-b border-border">
        <ToolbarGroup>
          <ShortcutTip label={s.showTree ? "Hide files" : "Show files"} keys={[]}>
            <ToolbarButton aria-label={s.showTree ? "Hide files" : "Show files"} aria-pressed={s.showTree} data-testid="editor-toggle-tree" onClick={() => setShowTree(tabId, !s.showTree)}>
              <Icon name="sidebar" />
            </ToolbarButton>
          </ShortcutTip>
          <TargetPicker tabId={tabId} s={s} onPick={pickTarget} />
        </ToolbarGroup>
        <ToolbarGroup align="end">
          <ShortcutTip label="Open file" keys={["⌘", "P"]}>
            <ToolbarButton aria-label="Open file" data-testid="editor-quick-open-button" onClick={() => setQuickOpen(tabId, true)}>
              <Icon name="file" />
            </ToolbarButton>
          </ShortcutTip>
          <ShortcutTip label="Search in project" keys={["⌘", "⇧", "F"]}>
            <ToolbarButton aria-label="Search in project" data-testid="editor-search-button" onClick={openSearch}>
              <Icon name="search" />
            </ToolbarButton>
          </ShortcutTip>
          <ShortcutTip label="Refresh" keys={[]}>
            <ToolbarButton aria-label="Refresh" onClick={() => void refreshTree(tabId)}>
              <Icon name="refresh" />
            </ToolbarButton>
          </ShortcutTip>
        </ToolbarGroup>
      </Toolbar>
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
          <div className={cn("flex min-h-0 flex-col border-r border-border bg-surface", doc === null ? "w-full" : "w-56 shrink-0 @max-lg:w-40")}>
            <SegmentedControl value={s.pane} onValueChange={(v) => setPane(tabId, v === "search" ? "search" : "files")} className="m-2 shrink-0" aria-label="Left pane">
              <SegmentedControlItem value="files">Files</SegmentedControlItem>
              <SegmentedControlItem value="search">Search</SegmentedControlItem>
            </SegmentedControl>
            {s.pane === "files" ? (
              <FileTree tabId={tabId} s={s} readOnly={readOnly} onDelete={(path) => setConfirm({ kind: "delete", path, name: nameOf(path) })} />
            ) : (
              <ProjectSearch tabId={tabId} s={s} focusSeq={searchFocus} />
            )}
          </div>
        ) : null}
        {doc !== null ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DocTabs tabId={tabId} s={s} onClose={askClose} />
            <DocBody tabId={tabId} doc={doc} s={s} />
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
        title={confirm?.kind === "delete" ? `Move “${confirm.name}” to the Trash?` : "Discard unsaved changes?"}
        description={
          confirm?.kind === "close"
            ? `${nameOf(confirm.path)} has changes that are not saved.`
            : confirm?.kind === "target"
              ? "Open files close when you switch checkouts, and their unsaved changes are lost."
              : confirm?.kind === "delete"
                ? deleteText(dirtyUnder(s.docs, confirm.path).length)
                : ""
        }
        confirmLabel={confirm?.kind === "delete" ? "Move to Trash" : "Discard"}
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
