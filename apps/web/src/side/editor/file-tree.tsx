import type { EditorDirEntry, EditorGitMark } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { StatusDot } from "@/components/ui/status";
import { cn } from "@/lib/utils";
import { fileIconOf } from "@/scm/file-icon";
import { ChangeLetter } from "@/scm/git-file";
import {
  createEntry,
  type EditorTabState,
  openFile,
  renameEntry,
  reveal,
  say,
  setEditing,
  toggleDir,
} from "./editor-store";
import { MARK_LABEL, validName } from "./editor-view";

/*
 * The Editor's file tree: folders load when opened (`EditorListDir`: `.gitignore` respected,
 * `.git`, `node_modules` and `.aftermath` never listed). A changed file (and its folders) carries
 * a git dot. Right click (or Shift+F10 / the Menu key on a row): new file, new folder, rename,
 * delete (to the Trash), reveal in Finder, copy path. Names are typed in place.
 */

const MARK_TONE: Readonly<Record<EditorGitMark, "warning" | "success" | "danger" | "info">> = {
  modified: "warning",
  renamed: "info",
  added: "success",
  untracked: "success",
  deleted: "danger",
  conflicted: "danger",
};

/** Indent per depth level, from the spacing tokens (computed, so a style rather than a class). */
const indentOf = (depth: number): React.CSSProperties => ({ paddingLeft: `calc(${2 + 4 * Math.min(depth, 12)} * var(--space-1))` });

/** The lines down from each open folder over a row. */
function Guides({ depth }: { depth: number }) {
  return Array.from({ length: Math.min(depth, 12) }, (_, i) => (
    <span key={i} aria-hidden="true" className="absolute inset-y-0 w-px bg-sidebar-line" style={{ left: `calc(${3.25 + 4 * i} * var(--space-1))` }} />
  ));
}

const ROW =
  "relative z-10 flex h-6.5 w-full min-w-0 shrink-0 items-center gap-2 pr-3 text-left text-ui-base text-text outline-none -outline-offset-2 hover:bg-s3-fill focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring data-[active=true]:bg-s3-fill";

/** A changed entry's name takes its change's colour. */
const MARK_TEXT: Readonly<Partial<Record<EditorGitMark, string>>> = {
  modified: "text-status-warning",
  added: "text-status-success",
  untracked: "text-status-success",
  deleted: "text-status-danger",
  conflicted: "text-status-danger",
};

const parentOf = (path: string): string => path.split("/").slice(0, -1).join("/");
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);

function NameInput({ initial, onDone, label }: { initial: string; onDone: (name: string | null) => void; label: string }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <Input
      ref={ref}
      aria-label={label}
      data-testid="editor-tree-name-input"
      value={value}
      className="h-7 py-0 text-ui-base"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish(value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        }
      }}
      onBlur={() => finish(null)}
    />
  );
}

function EntryMenu({
  tabId,
  entry,
  there,
  readOnly,
  onDelete,
  children,
}: {
  tabId: string;
  entry: EditorDirEntry;
  /** The files are on another machine. */
  there: boolean;
  readOnly: string | null;
  onDelete: (path: string) => void;
  children: React.ReactNode;
}) {
  const dir = entry.kind === "dir" ? entry.path : parentOf(entry.path);
  const blocked = readOnly !== null;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent data-testid="editor-tree-menu">
        <ContextMenuItem disabled={blocked} {...(blocked ? { disabledReason: readOnly } : {})} onSelect={() => setEditing(tabId, { kind: "new", dir, entry: "file" })}>
          <Icon name="fileAdd" />
          New file
        </ContextMenuItem>
        <ContextMenuItem disabled={blocked} {...(blocked ? { disabledReason: readOnly } : {})} onSelect={() => setEditing(tabId, { kind: "new", dir, entry: "dir" })}>
          <Icon name="folderAdd" />
          New folder
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={blocked} {...(blocked ? { disabledReason: readOnly } : {})} onSelect={() => setEditing(tabId, { kind: "rename", path: entry.path })}>
          <Icon name="rename" />
          Rename
        </ContextMenuItem>
        <ContextMenuItem
          variant="destructive"
          disabled={blocked}
          {...(blocked ? { disabledReason: readOnly } : {})}
          onSelect={() => onDelete(entry.path)}
        >
          <Icon name="delete" />
          {there ? "Delete" : "Move to Trash"}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {/* Finder shows this Mac's files only. */}
        {there ? null : (
          <ContextMenuItem onSelect={() => void reveal(tabId, entry.path, "reveal")}>
            <Icon name="folderOpen" />
            Reveal in Finder
          </ContextMenuItem>
        )}
        <ContextMenuItem
          onSelect={() =>
            void navigator.clipboard.writeText(entry.path).then(
              () => say(tabId, "Path copied"),
              () => say(tabId, "Could not copy the path", "danger"),
            )
          }
        >
          <Icon name="copy" />
          Copy path
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function DirChildren({ tabId, s, dir, depth, readOnly, onDelete }: { tabId: string; s: EditorTabState; dir: string; depth: number; readOnly: string | null; onDelete: (path: string) => void }) {
  const state = s.dirs.get(dir);
  const editingNew = s.editing?.kind === "new" && s.editing.dir === dir ? s.editing : null;
  return (
    <>
      {editingNew !== null ? (
        <div className="relative z-10 flex h-7 shrink-0 items-center gap-2 pr-2" style={indentOf(depth)}>
          <Icon name={editingNew.entry === "dir" ? "folder" : "file"} size="sm" className="shrink-0 text-s3-muted" />
          <NameInput
            initial=""
            label={editingNew.entry === "dir" ? "New folder name" : "New file name"}
            onDone={(name) => {
              setEditing(tabId, null);
              if (name === null || name === "") return;
              if (!validName(name)) return say(tabId, "That name cannot be used", "danger");
              void createEntry(tabId, join(dir, name), editingNew.entry);
            }}
          />
        </div>
      ) : null}
      {state === undefined || state.kind === "loading" ? (
        <div className="flex h-6.5 items-center gap-2 text-ui-sm text-s3-muted" style={indentOf(depth)}>
          <Spinner className="size-icon-sm" />
          Loading…
        </div>
      ) : state.kind === "error" ? (
        <div className="py-1 pr-2 text-ui-sm text-status-danger" style={indentOf(depth)}>{state.message}</div>
      ) : (
        <>
          {state.entries.map((entry) => (
            <TreeRow key={entry.path} tabId={tabId} s={s} entry={entry} depth={depth} readOnly={readOnly} onDelete={onDelete} />
          ))}
          {state.truncated ? <div className="py-1 text-ui-sm text-s3-muted" style={indentOf(depth)}>Not every entry is shown</div> : null}
          {state.entries.length === 0 && editingNew === null ? (
            <div className="py-1 text-ui-sm text-s3-muted" style={indentOf(depth)}>Empty</div>
          ) : null}
        </>
      )}
    </>
  );
}

function TreeRow({ tabId, s, entry, depth, readOnly, onDelete }: { tabId: string; s: EditorTabState; entry: EditorDirEntry; depth: number; readOnly: string | null; onDelete: (path: string) => void }) {
  const open = entry.kind === "dir" && s.expanded.has(entry.path);
  const mark = s.marks.get(entry.path);
  const renaming = s.editing?.kind === "rename" && s.editing.path === entry.path;
  if (renaming) {
    return (
      <div className="relative z-10 flex h-7 shrink-0 items-center gap-2 pr-2" style={indentOf(depth)}>
        <Icon name={entry.kind === "dir" ? "folder" : fileIconOf(entry.path)} size="sm" className="shrink-0 text-s3-muted" />
        <NameInput
          initial={entry.name}
          label={`Rename ${entry.name}`}
          onDone={(name) => {
            setEditing(tabId, null);
            if (name === null || name === entry.name) return;
            if (!validName(name)) return say(tabId, "That name cannot be used", "danger");
            void renameEntry(tabId, entry.path, join(parentOf(entry.path), name));
          }}
        />
      </div>
    );
  }
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "F2" && readOnly === null) {
      e.preventDefault();
      setEditing(tabId, { kind: "rename", path: entry.path });
    } else if (entry.kind === "dir" && ((e.key === "ArrowRight" && !open) || (e.key === "ArrowLeft" && open))) {
      e.preventDefault();
      toggleDir(tabId, entry.path);
    }
  };
  return (
    <>
      <EntryMenu tabId={tabId} there={s.target?.kind === "thread"} entry={entry} readOnly={readOnly} onDelete={onDelete}>
        <button
          type="button"
          data-testid="editor-tree-row"
          data-path={entry.path}
          data-kind={entry.kind}
          data-active={entry.kind === "file" && s.active === entry.path}
          aria-expanded={entry.kind === "dir" ? open : undefined}
          className={ROW}
          style={indentOf(depth)}
          onClick={() => (entry.kind === "dir" ? toggleDir(tabId, entry.path) : openFile(tabId, entry.path))}
          onKeyDown={onKeyDown}
        >
          <Guides depth={depth} />
          {entry.kind === "dir" ? (
            <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" className="size-3 shrink-0 text-s3-muted" />
          ) : (
            <span className="size-3 shrink-0" aria-hidden="true" />
          )}
          <Icon
            name={entry.kind === "dir" ? (open ? "folderOpen" : "folder") : fileIconOf(entry.path)}
            size="sm"
            className={cn("shrink-0", (entry.kind === "dir" && mark !== undefined ? MARK_TEXT[mark] : undefined) ?? "text-s3-muted")}
          />
          <span className={cn("min-w-0 flex-1 truncate", mark !== undefined && MARK_TEXT[mark])}>{entry.name}</span>
          {mark === undefined ? null : entry.kind === "dir" ? (
            <StatusDot data-testid="editor-tree-mark" data-mark={mark} tone={MARK_TONE[mark]} label={MARK_LABEL[mark]} className="size-1.5" />
          ) : (
            <ChangeLetter data-testid="editor-tree-mark" data-mark={mark} change={mark} />
          )}
        </button>
      </EntryMenu>
      {open ? <DirChildren tabId={tabId} s={s} dir={entry.path} depth={depth + 1} readOnly={readOnly} onDelete={onDelete} /> : null}
    </>
  );
}

/** The whole tree of the tab's checkout. `readOnly`: why writes are refused now (a running card), else null. */
export function FileTree({ tabId, s, readOnly, onDelete }: { tabId: string; s: EditorTabState; readOnly: string | null; onDelete: (path: string) => void }) {
  return (
    <div role="group" aria-label="Files" data-testid="editor-tree" className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1.5 pl-1.5">
      <DirChildren tabId={tabId} s={s} dir="" depth={0} readOnly={readOnly} onDelete={onDelete} />
    </div>
  );
}
