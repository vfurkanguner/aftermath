import { modHeld } from "@/lib/os";
import {
  FILE_QUERY_MIN_CHARS,
  isGeneralProject,
  SEARCH_KINDS,
  SEARCH_QUERY_MAX_CHARS,
  type SearchHit,
  type SearchKind,
  type Thread,
  type Workspace,
} from "@aftermath/contracts";
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { getThreadMeta, useWorkspace } from "@/data/store";
import { activePanelKind, hasDockPanels, useDockState } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useIsHostOwner } from "@/remote/remote-config";
import { type CommandContext, type SpotlightCommand, matchCommands } from "./commands";
import {
  COMMANDS_GROUP_LABEL,
  EMPTY_HINT_TEXT,
  KEY_HINTS_TEXT,
  FILES_TRUNCATED_TEXT,
  RECENT_GROUP_LABEL,
  SCOPE_PROJECT_LABEL,
  SEARCH_FAILED_TEXT,
  SEARCH_GROUP_LABELS,
  SPOTLIGHT_DESCRIPTION,
  SPOTLIGHT_PLACEHOLDER,
  SPOTLIGHT_PREFIXES,
  SPOTLIGHT_RECENT_THREADS,
  SPOTLIGHT_TITLE,
  type SpotlightPrefixScope,
  emptyText,
  indexingText,
} from "./constants";
import { cardKeyTarget, isKeyHit } from "./card-key-target";
import { type OpenOptions, openCardKeyTarget, openHit, openThreadTarget } from "./openers";
import { BookmarksGroup } from "@/chat/turn-rail/spotlight-bookmarks";
import { ResultRow } from "./result-row";
import { useSearch } from "./use-search";

/*
 * The ⌘K Spotlight dialog (phase 10). Radix `Dialog` + cmdk `Command` with `shouldFilter={false}`:
 * the server already ranked and capped its hits, so cmdk never filters them again; commands are
 * matched locally. The body mounts only while open, so its query, its search subscription and
 * its timers all go away on close. Enter (⌘Enter: to the right) closes the dialog first; the
 * chosen action runs once the dialog has given focus back (`onCloseAutoFocus`), so the opener's
 * own focus (a composer, a terminal) is never overwritten by the dialog's focus restore.
 */

/** What the input asks for: every group, or one prefix's group; `query` has the prefix stripped. */
interface ParsedInput {
  readonly scope: "all" | SpotlightPrefixScope;
  readonly query: string;
}

const PREFIX_SCOPES = Object.keys(SPOTLIGHT_PREFIXES) as SpotlightPrefixScope[];

const parseInput = (input: string): ParsedInput => {
  const trimmed = input.trimStart();
  for (const scope of PREFIX_SCOPES) {
    const prefix = SPOTLIGHT_PREFIXES[scope];
    if (trimmed.startsWith(prefix)) return { scope, query: trimmed.slice(prefix.length).trim() };
  }
  return { scope: "all", query: trimmed.trim() };
};

const NO_KINDS: ReadonlyArray<SearchKind> = [];
const CARD_KINDS: ReadonlyArray<SearchKind> = ["card"];
const FILE_KINDS: ReadonlyArray<SearchKind> = ["file"];
const KINDS_WITHOUT_FILES: ReadonlyArray<SearchKind> = SEARCH_KINDS.filter((k) => k !== "file");

/** The server kinds a parsed input asks for; files only from `FILE_QUERY_MIN_CHARS` characters. */
const kindsFor = ({ scope, query }: ParsedInput): ReadonlyArray<SearchKind> => {
  const files = query.length >= FILE_QUERY_MIN_CHARS;
  if (scope === "commands") return NO_KINDS;
  if (scope === "cards") return CARD_KINDS;
  if (scope === "files") return files ? FILE_KINDS : NO_KINDS;
  return files ? SEARCH_KINDS : KINDS_WITHOUT_FILES;
};

/** The most recently updated threads across all projects (the workspace's own `updatedAt`). */
const recentThreads = (workspace: Workspace | null): Thread[] =>
  (workspace?.projects ?? [])
    .flatMap((entry) => entry.threads.filter((t) => t.bot === undefined))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, SPOTLIGHT_RECENT_THREADS);

const ROW_ID = {
  recent: (threadId: string) => `recent:${threadId}`,
  command: (commandId: string) => `command:${commandId}`,
  hit: (hit: SearchHit) => `${hit.kind}:${hit.id}`,
  /** Under the `card:` prefix (an own row); a server hit's id is a uuid, never `key:...`. */
  cardKey: (key: string) => `card:key:${key.toLowerCase()}`,
};
const groupTestId = (group: string): string => `spotlight-group-${group}`;
/** Every row (this file's and the Bookmarks group's) carries its id here (`ResultRow`). */
const ROW_SELECTOR = "[data-row-id]";
/** Row ids this file builds; any other id in the list belongs to a mounted group (Bookmarks). */
const OWN_ROW_PREFIXES = ["recent:", "command:", ...SEARCH_KINDS.map((kind) => `${kind}:`)];
const isOwnRowId = (id: string): boolean => OWN_ROW_PREFIXES.some((prefix) => id.startsWith(prefix));
const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);
const FILES_HINT = `Type ${FILE_QUERY_MIN_CHARS}+ characters to search files`;
const ENTER_KEY = "Enter";

/** The dialog body: mounted only while the Spotlight is open. */
function SpotlightBody({
  initialQuery,
  inputRef,
  pick,
}: {
  initialQuery: string;
  inputRef: RefObject<HTMLInputElement | null>;
  /** Closes the dialog, then runs `action`. */
  pick: (action: () => void) => void;
}) {
  const workspace = useWorkspace();
  const dock = useDockState();
  const [input, setInput] = useState(initialQuery);
  const [selected, setSelected] = useState("");
  const [projectOnly, setProjectOnly] = useState(false);
  /** ⌘ was held on the Enter or the click that picked the row: open to the right. */
  const split = useRef(false);

  const parsed = parseInput(input);
  const scopeProjectId = projectOnly ? dock.activeProjectId : null;
  const kinds = kindsFor(parsed);
  // Review P10-M7: with a worktree thread focused, file hits come from its own worktree.
  const activeThreadId = dock.activeThreadId;
  const worktreeThreadId =
    activeThreadId !== null && getThreadMeta(activeThreadId)?.worktree !== undefined ? activeThreadId : null;
  const { result, loading, failed } = useSearch(parsed.query, kinds, scopeProjectId, worktreeThreadId);

  const projectNames = useMemo(
    () =>
      new Map(
        (workspace?.projects ?? []).map(
          (e) => [e.project.id, isGeneralProject(e.project) ? "Daily thread" : e.project.name] as const,
        ),
      ),
    [workspace],
  );
  const recent = useMemo(() => recentThreads(workspace), [workspace]);
  // Card keys: "AFT-123" (any case) offers that card first, in every scope that holds cards.
  const keyTarget =
    parsed.scope === "all" || parsed.scope === "cards"
      ? cardKeyTarget(
          parsed.query,
          (workspace?.projects ?? []).filter((e) => !isGeneralProject(e.project)).map((e) => e.project),
        )
      : null;
  const hostOwner = useIsHostOwner();
  const ctx: CommandContext = {
    activeProjectId: dock.activeProjectId,
    fallbackProjectId: workspace?.projects.find((e) => !isGeneralProject(e.project))?.project.id,
    activeKind: activePanelKind(),
    hasPanels: hasDockPanels(),
    hostOwner,
  };

  const emptyQuery = parsed.scope === "all" && parsed.query === "";
  const showCommands = parsed.scope === "all" || parsed.scope === "commands";
  const commands: SpotlightCommand[] = showCommands
    ? matchCommands(parsed.query, ctx, emptyQuery || parsed.scope === "commands" ? Infinity : undefined)
    : [];
  // Hits of kinds this input no longer asks for (a reply that raced a prefix change) are not shown.
  const hits = kinds.length === 0 ? [] : (result?.hits ?? []).filter((h) => kinds.includes(h.kind));
  // Card keys: the server's own exact hit for the key (its snippet starts with the key) is the
  // card row itself, opened by its id; the local key row only stands in until it arrives.
  const keyRow = keyTarget !== null && !hits.some((h) => isKeyHit(h, keyTarget.key)) ? keyTarget : null;
  const groups = SEARCH_KINDS.map((kind) => ({ kind, hits: hits.filter((h) => h.kind === kind) })).filter(
    (g) => g.hits.length > 0,
  );

  const rowIds = [
    ...(emptyQuery ? recent.map((t) => ROW_ID.recent(t.id)) : []),
    ...(keyRow !== null ? [ROW_ID.cardKey(keyRow.key)] : []),
    ...commands.map((c) => ROW_ID.command(c.id)),
    ...groups.flatMap((g) => g.hits.map(ROW_ID.hit)),
  ];
  /*
   * The rows the list shows, in DOM order, including the Bookmarks group's (which loads its own
   * list). One MutationObserver on the list; its callback runs before the next input event.
   */
  const listRef = useRef<HTMLDivElement>(null);
  const [domIds, setDomIds] = useState<ReadonlyArray<string>>([]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const read = (): void => {
      const ids = [...list.querySelectorAll<HTMLElement>(ROW_SELECTOR)].map((el) => el.dataset.rowId ?? "");
      setDomIds((prev) => (sameIds(prev, ids) ? prev : ids));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(list, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  /*
   * The selection, derived during render: the chosen row while it is still listed (this file's
   * rows by this render's ids, the Bookmarks rows by the DOM), else the first row. Never an id
   * of a vanished row, so no Enter is swallowed after new results.
   */
  const ownIds = new Set(rowIds);
  const listed = (id: string): boolean => (isOwnRowId(id) ? ownIds.has(id) : domIds.includes(id));
  const effective = listed(selected) ? selected : (domIds.find(listed) ?? rowIds[0] ?? "");

  const options = (): OpenOptions => ({ split: split.current });
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === ENTER_KEY) split.current = modHeld(e);
  };
  const onRowPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    split.current = modHeld(e);
  };

  const filesAsked = parsed.scope === "all" || parsed.scope === "files";
  const showFilesHint = filesAsked && parsed.query.length > 0 && parsed.query.length < FILE_QUERY_MIN_CHARS;
  const typed = !emptyQuery && (parsed.query !== "" || parsed.scope === "commands");
  // Only after a search that could find something ran (not "/ab" under the files threshold).
  const searched = kinds.length > 0 || showCommands;
  const showEmpty =
    typed && searched && !loading && !failed && rowIds.length === 0 && domIds.length === 0;
  const indexPending = result?.indexPending ?? 0;

  return (
    <Command
      shouldFilter={false}
      loop
      value={effective}
      onValueChange={setSelected}
      onKeyDown={onKeyDown}
      label={SPOTLIGHT_TITLE}
      className="bg-transparent text-text"
    >
      <CommandInput
        ref={inputRef}
        data-testid="spotlight-input"
        value={input}
        onValueChange={setInput}
        maxLength={SEARCH_QUERY_MAX_CHARS + 1}
        placeholder={SPOTLIGHT_PLACEHOLDER}
        // One surface: the input spans the dialog's width (the icon sits in its padding) and its
        // bottom hairline is the only divider, brightening while the input holds focus.
        wrapperClassName="relative h-12 border-b-0 px-0"
        iconClassName="pointer-events-none absolute left-3 text-text-muted opacity-100"
        className="h-12 rounded-none pr-3 pl-9 text-[15px] text-text shadow-[inset_0_-1px_0_0_var(--border)] placeholder:text-text-muted focus-visible:shadow-[inset_0_-1px_0_0_var(--ring)]"
      />
      <CommandList ref={listRef} className="max-h-[min(60vh,480px)] px-1.5 py-1.5">
        {emptyQuery && recent.length > 0 ? (
          <CommandGroup data-testid={groupTestId("recent")} heading={RECENT_GROUP_LABEL}>
            {recent.map((thread) => (
              <ResultRow
                key={thread.id}
                value={ROW_ID.recent(thread.id)}
                kind="recent"
                title={thread.title}
                projectName={projectNames.get(thread.projectId)}
                onPointerDown={onRowPointerDown}
                onSelect={() => {
                  const opts = options();
                  pick(() => openThreadTarget(thread.id, thread.projectId, opts));
                }}
              />
            ))}
          </CommandGroup>
        ) : null}
        {emptyQuery ? <BookmarksGroup query="" pick={pick} options={options} onRowPointerDown={onRowPointerDown} /> : null}
        {keyRow !== null ? (
          <CommandGroup data-testid={groupTestId("card-key")} heading={SEARCH_GROUP_LABELS.card}>
            <ResultRow
              value={ROW_ID.cardKey(keyRow.key)}
              kind="card"
              title={keyRow.key}
              projectName={keyRow.projectName}
              onPointerDown={onRowPointerDown}
              onSelect={() => pick(() => openCardKeyTarget(keyRow.key, keyRow.projectId))}
            />
          </CommandGroup>
        ) : null}
        {commands.length > 0 ? (
          <CommandGroup data-testid={groupTestId("command")} heading={COMMANDS_GROUP_LABEL}>
            {commands.map((command) => (
              <ResultRow
                key={command.id}
                value={ROW_ID.command(command.id)}
                kind="command"
                title={command.title}
                shortcut={command.shortcut}
                commandId={command.id}
                icon={command.icon}
                onPointerDown={onRowPointerDown}
                onSelect={() => {
                  const at: CommandContext = {
                    ...ctx,
                    activeKind: activePanelKind(),
                    hasPanels: hasDockPanels(),
                  };
                  pick(() => command.run(at));
                }}
              />
            ))}
          </CommandGroup>
        ) : null}
        {!emptyQuery && parsed.scope === "all" ? <BookmarksGroup query={parsed.query} pick={pick} options={options} onRowPointerDown={onRowPointerDown} /> : null}
        {groups.map((group) => (
          <CommandGroup
            key={group.kind}
            data-testid={groupTestId(group.kind)}
            heading={SEARCH_GROUP_LABELS[group.kind]}
          >
            {group.hits.map((hit) => (
              <ResultRow
                key={hit.id}
                value={ROW_ID.hit(hit)}
                kind={hit.kind}
                title={hit.kind === "file" ? (hit.path ?? hit.title) : hit.title}
                projectName={projectNames.get(hit.projectId)}
                snippet={hit.snippet}
                onPointerDown={onRowPointerDown}
                onSelect={() => {
                  const opts = options();
                  pick(() => openHit(hit, opts));
                }}
              />
            ))}
          </CommandGroup>
        ))}
      </CommandList>
      {/* Outside the listbox: an empty listbox with a text child fails `aria-required-children`. */}
      {/* Mounted once, only its text changes, so the empty state is announced. */}
      <div role="status" className={showEmpty ? "flex flex-col items-center px-3 py-6 text-center text-sm text-text-muted" : undefined}>
        {showEmpty ? (
          <>
            <span data-testid="spotlight-empty-illustration" aria-hidden="true" className="mt-2 mb-4 flex size-12 items-center justify-center rounded-card border border-sidebar-line bg-s3-fill text-text">
              <Icon name="noResults" size="auto" className="size-6" />
            </span>
            <div data-testid="spotlight-empty">{emptyText(parsed.query)}</div>
            <div data-testid="spotlight-empty-hint" className="mt-1 text-xs">
              {EMPTY_HINT_TEXT}
            </div>
          </>
        ) : null}
      </div>
      <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-text-muted">
        <button
          type="button"
          data-testid="spotlight-scope-project"
          aria-pressed={projectOnly}
          disabled={dock.activeProjectId === null}
          // cmdk's root handles Enter for the selected row whatever the target; the chip's own
          // Enter must toggle the chip.
          onKeyDown={(e) => {
            if (e.key === ENTER_KEY) e.stopPropagation();
          }}
          onClick={() => {
            setProjectOnly((on) => !on);
            inputRef.current?.focus();
          }}
          className={cn(
            "h-6 rounded-full border px-2.5 text-xs transition-colors disabled:opacity-50",
            projectOnly ? "border-text-muted bg-surface-2 text-text" : "border-border text-text-muted hover:text-text",
          )}
        >
          {SCOPE_PROJECT_LABEL}
        </button>
        <span data-testid="spotlight-key-hints">{KEY_HINTS_TEXT}</span>
        {showFilesHint ? <span>{FILES_HINT}</span> : null}
        {failed ? <span className="text-danger">{SEARCH_FAILED_TEXT}</span> : null}
        <span className="ml-auto flex items-center gap-3">
          {result?.filesTruncated === true ? (
            <span data-testid="spotlight-files-truncated">{FILES_TRUNCATED_TEXT}</span>
          ) : null}
          {indexPending > 0 ? <span data-testid="spotlight-indexing">{indexingText(indexPending)}</span> : null}
        </span>
      </div>
    </Command>
  );
}

/** The rail's one tab stop (the active turn's tick, unless the owner moved through the rail). */
const RAIL_TAB_STOP_SELECTOR = '[data-testid="turn-rail-tick"][tabindex="0"]';
/** The conversation scroller the rail made a tab stop. */
const CONVERSATION_STOP_SELECTOR = "[data-rail-stop]";

/**
 * Review P10-M6: the opener is gone (a rail tick the rail's window unmounted while the Spotlight
 * was open). Focus goes to the rail's current tab stop in the opener's panel, else to that
 * panel's conversation scroller, never to `<body>`.
 */
const fallbackFocus = (panel: HTMLElement | null): HTMLElement | null => {
  if (panel === null || !panel.isConnected) return null;
  return (
    panel.querySelector<HTMLElement>(RAIL_TAB_STOP_SELECTOR) ??
    panel.querySelector<HTMLElement>(CONVERSATION_STOP_SELECTOR)
  );
};

export function SpotlightDialog({
  open,
  initialQuery,
  bodyKey,
  inputRef,
  restoreFocus,
  restorePanel,
  onOpenChange,
}: {
  open: boolean;
  initialQuery: string;
  /** Changes when `openSpotlight(text)` re-opens with a new query: the body remounts with it. */
  bodyKey: number;
  inputRef: RefObject<HTMLInputElement | null>;
  /** The element focused before the Spotlight opened: focus returns there on close. */
  restoreFocus: RefObject<HTMLElement | null>;
  /** The dock panel that element sat in (the fallback when the element is gone). */
  restorePanel: RefObject<HTMLElement | null>;
  onOpenChange: (open: boolean) => void;
}) {
  /** The picked row's action, run once the dialog has closed and given focus back. */
  const pending = useRef<(() => void) | null>(null);
  const pick = (action: () => void): void => {
    pending.current = action;
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="spotlight"
        showCloseButton={false}
        onOpenAutoFocus={(e) => {
          // The input has no autoFocus: focusing it here, once the dialog's focus trap is
          // listening, lets the trap return a stray focus on a Radix guard to it (audit G12).
          e.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          const action = pending.current;
          pending.current = null;
          // Radix would focus the dialog's trigger, and the Spotlight has none (⌘K, openSpotlight),
          // so focus would fall to <body>. Focus goes back to the element focused before ⌘K
          // first; the picked action runs after, so a composer or terminal it focuses keeps
          // focus, and an action that focuses nothing leaves it where it was.
          e.preventDefault();
          const previous = restoreFocus.current;
          const panel = restorePanel.current;
          restoreFocus.current = null;
          restorePanel.current = null;
          if (previous?.isConnected === true) previous.focus({ preventScroll: true });
          else if (previous !== null) fallbackFocus(panel)?.focus({ preventScroll: true });
          if (action !== null) queueMicrotask(action);
        }}
        className="top-[14%] max-w-[calc(100%-2rem)] translate-y-0 gap-0 overflow-hidden rounded-xl border-border bg-surface p-0 text-text shadow-2xl sm:max-w-[640px]"
      >
        <DialogTitle className="sr-only">{SPOTLIGHT_TITLE}</DialogTitle>
        <DialogDescription className="sr-only">{SPOTLIGHT_DESCRIPTION}</DialogDescription>
        <SpotlightBody key={bodyKey} initialQuery={initialQuery} inputRef={inputRef} pick={pick} />
      </DialogContent>
    </Dialog>
  );
}
