import type { Note } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  createNote,
  loadNotes,
  NOTE_FAILURE_COPY,
  noteFileName,
  noteMatches,
  noteTitleOf,
  setNoteArchived,
  setNotePinned,
  useNotes,
} from "@/data/notes";
import { useWorkspace } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { agoText } from "@/scm/scm-view";
import { onTabClosed, type SideTab } from "../side-tabs-store";
import type { SaveStatus } from "./autosave";
import { NoteEditor } from "./note-editor";
import { adoptStored, autosaveOf, beginEdit, discardDraft, noteTextNow, saveFailureOf } from "./note-drafts";

/*
 * The side panel's Notes tab (owner request 2026-12-10): the current project's markdown notes (or
 * the Global ones), kept in Aftermath's database, never in the repo. A list with search and New
 * note; pinned notes first; deleted ones in an Archived group, restorable. A note opens in a
 * CodeMirror markdown editor with a live preview toggle; it saves itself a moment after each edit
 * (⌘S saves at once). Export writes a `.md` file. The composer's `@` attaches a note to a message.
 */

type Scope = "project" | "global";

/** Per tab, what the owner picked: kept while the tab is hidden (only the active tab is mounted). */
interface TabMemory {
  scope: Scope;
  openId: string | null;
  query: string;
  preview: boolean;
  archivedOpen: boolean;
}
const memory = new Map<string, TabMemory>();
const memoryOf = (tabId: string): TabMemory => {
  let m = memory.get(tabId);
  if (m === undefined) {
    m = { scope: "project", openId: null, query: "", preview: false, archivedOpen: false };
    memory.set(tabId, m);
  }
  return m;
};

onTabClosed((tab) => {
  if (tab.kind === "notes") memory.delete(tab.id);
});

const isSave = (e: KeyboardEvent): boolean => (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s";

function Tip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function ToolAction({
  label,
  icon,
  testId,
  pressed,
  onClick,
}: {
  label: string;
  icon: IconName;
  testId: string;
  pressed?: boolean;
  onClick: () => void;
}) {
  return (
    <Tip label={label}>
      <ToolbarButton aria-label={label} aria-pressed={pressed} data-testid={testId} onClick={onClick}>
        <Icon name={icon} />
      </ToolbarButton>
    </Tip>
  );
}

/** Writes the note to a `.md` file through the window's download (a save dialog in the app). */
const exportNote = (title: string, body: string): void => {
  const url = URL.createObjectURL(new Blob([body], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = noteFileName({ title });
  link.dataset.testid = "note-export-link";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
};

function NoteRow({ note, onOpen, now }: { note: Note; onOpen: () => void; now: number }) {
  const archived = note.archivedMs !== null;
  return (
    <li data-testid="note-row" data-note-id={note.id} data-pinned={note.pinned || undefined} data-archived={archived || undefined} className="flex">
      <ListItem
        asChild
        icon={<Icon name={note.pinned && !archived ? "pin" : "note"} aria-label={note.pinned && !archived ? "Pinned" : undefined} />}
        title={<span data-testid="note-row-title">{noteTitleOf(note)}</span>}
        meta={archived ? `Archived ${agoText(note.archivedMs ?? now, now)}` : `Edited ${agoText(note.updatedMs, now)}`}
        className="w-full py-1.5"
      >
        <button type="button" onClick={onOpen} />
      </ListItem>
    </li>
  );
}

function NoteList({
  notes,
  load,
  mem,
  rerender,
  onOpen,
  onNew,
}: {
  notes: readonly Note[];
  load: "idle" | "loading" | "done" | "failed";
  mem: TabMemory;
  rerender: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const [query, setQuery] = useState(mem.query);
  // The text as the owner has it (an unsaved or failed draft included), as the open editor shows it.
  const matching = notes.filter((n) => noteMatches(noteTextNow(n), query));
  const live = matching.filter((n) => n.archivedMs === null);
  const archived = matching.filter((n) => n.archivedMs !== null).sort((a, b) => (b.archivedMs ?? 0) - (a.archivedMs ?? 0));
  const now = Date.now();
  if (load !== "done" && notes.length === 0) {
    return load === "failed" ? (
      <EmptyState className="h-full" illustration="error" illustrationSize="sm" title="Could not load the notes" description="Check the connection to Aftermath, then reopen this tab." />
    ) : (
      <div data-testid="notes-loading" className="flex items-center gap-2 p-4 text-ui-sm text-text-muted">
        <Spinner className="size-icon-sm" />
        Loading notes…
      </div>
    );
  }
  if (notes.length === 0) {
    return (
      <EmptyState
        data-testid="notes-empty"
        className="h-full"
        icon="note"
        title="No notes yet"
        description="Notes are kept in Aftermath, not in the repo. Mention one in a message with @."
        action={
          <Button type="button" size="sm" data-testid="notes-empty-new" onClick={onNew}>
            <Icon name="add" />
            New note
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-2">
        <Input
          type="search"
          aria-label="Search notes"
          data-testid="notes-search"
          placeholder="Search notes"
          value={query}
          className="h-7 py-0 text-ui-base"
          onChange={(e) => {
            setQuery(e.target.value);
            mem.query = e.target.value;
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {live.length === 0 && query !== "" ? (
          <p data-testid="notes-no-match" className="px-3 py-2 text-ui-sm text-text-muted">
            No notes match.
          </p>
        ) : null}
        <ul data-testid="notes-list" aria-label="Notes" className="flex flex-col">
          {live.map((n) => (
            <NoteRow key={n.id} note={n} now={now} onOpen={() => onOpen(n.id)} />
          ))}
        </ul>
        {archived.length > 0 ? (
          <section aria-label="Archived notes" className="mt-2">
            <button
              type="button"
              data-testid="notes-archived-toggle"
              aria-expanded={mem.archivedOpen}
              onClick={() => {
                mem.archivedOpen = !mem.archivedOpen;
                rerender();
              }}
              className="flex w-full items-center gap-1 rounded-md px-3 py-1 text-left text-ui-sm text-text-muted outline-none hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Icon name={mem.archivedOpen ? "chevronDown" : "chevronRight"} size="sm" aria-hidden />
              {`Archived (${archived.length})`}
            </button>
            {mem.archivedOpen ? (
              <ul data-testid="notes-archived" aria-label="Archived" className="flex flex-col">
                {archived.map((n) => (
                  <NoteRow key={n.id} note={n} now={now} onOpen={() => onOpen(n.id)} />
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

const STATUS_TEXT: Readonly<Record<Exclude<SaveStatus, "failed">, string>> = {
  saved: "Saved",
  dirty: "Edited",
  saving: "Saving…",
};

function NoteView({
  note,
  mem,
  rerender,
  focusTitle,
  onBack,
  onNotice,
  onReload,
}: {
  note: Note;
  mem: TabMemory;
  rerender: () => void;
  focusTitle: boolean;
  onBack: () => void;
  onNotice: (text: string | null) => void;
  /** Shows the note again as stored (after its draft was dropped). */
  onReload: () => void;
}) {
  const save = autosaveOf(note.id);
  const status = useSyncExternalStore(save.subscribe, save.status);
  const [draft, setDraft] = useState(() => {
    beginEdit(note);
    return noteTextNow(note);
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const archived = note.archivedMs !== null;
  const titleInput = useRef<HTMLInputElement>(null);
  /** Bumped when a newer stored version replaces the shown text (the editor takes it anew). */
  const [adopted, setAdopted] = useState(0);

  // A newer version arrived (the tab's reload, after another window's edit) while nothing here is
  // unsaved: show it, and edit from it, instead of saving over it as `stale` on the next keystroke.
  useEffect(() => {
    if (!adoptStored(note)) return;
    const d = { title: note.title, body: note.body };
    draftRef.current = d;
    setDraft(d);
    setAdopted((n) => n + 1);
  }, [note]);

  // Leaving the note (back, another tab, closing the column) saves what is unsaved at once.
  useEffect(() => () => void save.flush(), [save]);
  useEffect(() => {
    if (focusTitle) titleInput.current?.focus();
  }, [focusTitle]);

  const edit = (next: { title?: string; body?: string }) => {
    const d = { ...draftRef.current, ...next };
    draftRef.current = d;
    setDraft(d);
    save.edit(d);
  };
  const failureReason = status === "failed" ? (saveFailureOf(note.id) ?? "db") : null;
  const failure = failureReason === null ? null : NOTE_FAILURE_COPY[failureReason];
  /** Another window stored a newer version: drop this draft and show that one. */
  const loadLatest = async () => {
    discardDraft(note.id);
    // Fresh: a load already running (the tab's own) may predate the version that refused the save.
    await loadNotes(note.projectId, { fresh: true });
    onReload();
  };

  const act = async (what: "pin" | "archive" | "restore") => {
    onNotice(null);
    await save.flush();
    const r =
      what === "pin" ? await setNotePinned(note.id, !note.pinned) : await setNoteArchived(note.id, what === "archive");
    if (!r.ok) {
      onNotice(NOTE_FAILURE_COPY[r.reason]);
      return;
    }
    if (what === "archive") onBack();
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="note-view"
      data-note-id={note.id}
      data-save={status}
      onKeyDownCapture={(e) => {
        if (!isSave(e)) return;
        e.preventDefault();
        void save.flush();
      }}
    >
      <Toolbar aria-label="Note" className="border-b border-border">
        <ToolbarGroup className="min-w-0 flex-1">
          <ToolAction label="All notes" icon="arrowLeft" testId="note-back" onClick={onBack} />
          <input
            ref={titleInput}
            data-testid="note-title"
            aria-label="Note title"
            placeholder="Untitled"
            value={draft.title}
            readOnly={archived}
            onChange={(e) => edit({ title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                // On to the body, as a document's title would.
                (e.currentTarget.closest('[data-testid="note-view"]')?.querySelector(".cm-content") as HTMLElement | null)?.focus();
              }
            }}
            className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-1 text-ui-base font-medium text-text outline-none placeholder:text-text-muted focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        </ToolbarGroup>
        <ToolbarGroup align="end">
          <span
            data-testid="note-save-status"
            role={failure !== null ? "alert" : "status"}
            className={failure !== null ? "max-w-40 truncate text-ui-sm text-danger" : "text-ui-sm text-text-muted"}
          >
            {failure ?? STATUS_TEXT[status === "failed" ? "dirty" : status]}
          </span>
          {failureReason === "stale" ? (
            <ToolAction label="Load the latest version (drops this edit)" icon="refresh" testId="note-load-latest" onClick={() => void loadLatest()} />
          ) : null}
          <ToolAction
            label={mem.preview ? "Edit" : "Preview"}
            icon={mem.preview ? "edit" : "preview"}
            testId="note-preview-toggle"
            pressed={mem.preview}
            onClick={() => {
              mem.preview = !mem.preview;
              rerender();
            }}
          />
          {archived ? null : (
            <ToolAction
              label={note.pinned ? "Unpin" : "Pin to top"}
              icon={note.pinned ? "unpin" : "pin"}
              testId="note-pin"
              pressed={note.pinned}
              onClick={() => void act("pin")}
            />
          )}
          <ToolAction label="Export as .md" icon="download" testId="note-export" onClick={() => exportNote(draftRef.current.title, draftRef.current.body)} />
          {archived ? (
            <ToolAction label="Restore" icon="undo" testId="note-restore" onClick={() => void act("restore")} />
          ) : (
            <ToolAction label="Delete (moves to Archived)" icon="archive" testId="note-archive" onClick={() => void act("archive")} />
          )}
        </ToolbarGroup>
      </Toolbar>
      {archived ? (
        <div data-testid="note-archived-banner" role="status" className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-text-muted">
          <Icon name="archive" size="sm" aria-hidden />
          Archived. Restore it to edit.
        </div>
      ) : null}
      {/* The editor stays mounted under the preview: its undo history and selection are kept. */}
      <div className="min-h-0 flex-1" hidden={mem.preview}>
        <NoteEditor
          key={`${note.id}:${archived ? "ro" : "rw"}:${adopted}`}
          initial={draft.body}
          label={`Edit note ${noteTitleOf(draft)}`}
          readOnly={archived}
          onChange={(body) => edit({ body })}
        />
      </div>
      {mem.preview ? (
        <div data-testid="note-preview" className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {draft.body.trim() === "" ? (
            <p className="text-ui-sm text-text-muted">Nothing to preview yet.</p>
          ) : (
            <RichMarkdown text={draft.body} scopeId={`note-${note.id}`} streaming={false} holdDiagrams={false} variant="turn" />
          )}
        </div>
      ) : null}
    </div>
  );
}

export function NotesTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const mem = memoryOf(tab.id);
  const [, setNonce] = useState(0);
  const rerender = () => setNonce((n) => n + 1);
  const [notice, setNotice] = useState<string | null>(null);
  const [focusTitleOf, setFocusTitleOf] = useState<string | null>(null);
  const [viewNonce, setViewNonce] = useState(0);
  // A chat with no project (a draft before one is chosen) has Global notes only.
  const scope: Scope = chat.projectId === null ? "global" : mem.scope;
  const projectId = scope === "project" ? chat.projectId : null;
  const { notes, load } = useNotes(projectId);
  const projectName = useWorkspace()?.projects.find((p) => p.project.id === chat.projectId)?.project.name ?? "this project";
  const open = mem.openId === null ? undefined : notes.find((n) => n.id === mem.openId);

  const openNote = (id: string | null) => {
    mem.openId = id;
    setNotice(null);
    rerender();
  };
  const newNote = async () => {
    setNotice(null);
    const r = await createNote(projectId, "");
    if (!r.ok) {
      setNotice(NOTE_FAILURE_COPY[r.reason]);
      return;
    }
    mem.preview = false;
    setFocusTitleOf(r.note.id);
    openNote(r.note.id);
  };

  return (
    <div data-testid="notes-tab" data-scope={scope} data-load={load} data-chat={chat.key} className="flex h-full min-h-0 flex-col">
      {open === undefined ? (
        <Toolbar aria-label="Notes" className="border-b border-border">
          <ToolbarGroup>
            <SegmentedControl
              aria-label="Notes of"
              data-testid="notes-scope"
              value={scope}
              onValueChange={(v) => {
                mem.scope = v === "global" ? "global" : "project";
                mem.openId = null;
                rerender();
              }}
              className="h-7 [&>button]:h-6 [&>button]:px-2 [&>button]:text-ui-sm"
            >
              <SegmentedControlItem
                value="project"
                data-testid="notes-scope-project"
                disabled={chat.projectId === null}
                title={chat.projectId === null ? "Choose a project for this thread to see its notes" : `Notes of ${projectName}`}
              >
                Project
              </SegmentedControlItem>
              <SegmentedControlItem value="global" data-testid="notes-scope-global" title="Notes of no project, shown in every thread">
                Global
              </SegmentedControlItem>
            </SegmentedControl>
          </ToolbarGroup>
          <ToolbarGroup align="end">
            <ToolbarButton data-testid="notes-new" onClick={() => void newNote()}>
              <Icon name="add" />
              New note
            </ToolbarButton>
          </ToolbarGroup>
        </Toolbar>
      ) : null}
      {notice !== null ? (
        <div data-testid="notes-notice" role="alert" className="shrink-0 border-b border-border px-3 py-1.5 text-ui-sm text-danger">
          {notice}
        </div>
      ) : null}
      {open !== undefined ? (
        <NoteView
          key={`${open.id}:${viewNonce}`}
          note={open}
          mem={mem}
          rerender={rerender}
          focusTitle={focusTitleOf === open.id}
          onBack={() => {
            setFocusTitleOf(null);
            openNote(null);
          }}
          onNotice={setNotice}
          onReload={() => setViewNonce((n) => n + 1)}
        />
      ) : (
        <NoteList key={scope} notes={notes} load={load} mem={mem} rerender={rerender} onOpen={openNote} onNew={() => void newNote()} />
      )}
    </div>
  );
}
