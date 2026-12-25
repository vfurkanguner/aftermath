import type { DiffTotals } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { useDiffSummary } from "@/data/diff";
import { useProject, useThreadMeta } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { COMMAND_GLYPH } from "@/dock/shortcuts";
import { modalDialogOpen } from "@/lib/modal-open";
import { cn } from "@/lib/utils";
import { shortAgo } from "@/shell/sidebar-details";
import { bridge, openInBrowser, useBrowserTabRoom } from "./browser/browser-store";
import { ensureEditorTab, openFile } from "./editor/editor-store";
import { FILE_MATCHES_MAX, isExplicitUrl, matchFiles, toolMatches, urlOf } from "./launcher/launcher-search";
import { toolShortcutIndex, toolShortcutLabel } from "./launcher/launcher-keys";
import { ensurePinnedTabs } from "./launcher/pinned-tabs";
import { togglePinned, usePinnedTools } from "./launcher/pin-store";
import { projectFiles } from "./launcher/project-files";
import { type RecentEntry, type RecentTarget, recordRecent, rekeyRecents, type ToolKind, useRecents } from "./launcher/recent-store";
import { hostOf } from "./launcher/tool-status";
import { type ChatTools, useChatTools } from "./launcher/use-tool-statuses";
import { disabledNoteOf, SIDE_KINDS, type SideKind } from "./side-kinds";
import { activateTab, onTabsRekeyed, sideTabsOf } from "./side-tabs-store";

/*
 * The launcher a new tab starts as (and an empty set shows): a search field for a tool, a file of
 * the thread's checkout or a URL, then the tools, one row each, with what there is to tell about
 * the thread, a pin (it keeps a tool as a tab in the strip) and its ⌘1…⌘8 key. What was opened from
 * here lately follows. ↑ and ↓ move from the field through the rows; ↵ opens the highlighted one.
 */

export const SEARCH_PLACEHOLDER = "Open a tool, file or URL";
export const RECENT_HEADING = "Recently opened";
export const LAUNCHER_SEARCH_TESTID = "side-launcher-search";

/** How often the recent rows' times ("now", "4m") are redrawn. */
const TICK_MS = 30_000;

// A draft's recent list moves to its thread with its tabs.
onTabsRekeyed((from, to) => rekeyRecents(from, to));

const ICON_OF: Readonly<Record<RecentTarget["type"], IconName>> = { tool: "terminal", file: "file", url: "web" };

const iconOfTarget = (t: RecentTarget): IconName =>
  t.type === "tool" ? (SIDE_KINDS.find((k) => k.id === t.kind)?.icon ?? ICON_OF.tool) : ICON_OF[t.type];

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const MINUS = "−";

/** What a tool's recent row says, from the chat's state as it is opened. */
const toolEntry = (kind: SideKind, tools: ChatTools, ctx: { projectPath: string | null; branch: string | null; diff: DiffTotals | null }): Omit<RecentEntry, "at"> => {
  const target: RecentTarget = { type: "tool", kind: kind.id };
  switch (kind.id) {
    case "terminal":
      return { target, title: tools.shell ?? kind.title, detail: ctx.projectPath ?? "" };
    case "changes":
      return {
        target,
        title: ctx.branch === null ? kind.title : `${kind.title} on ${ctx.branch}`,
        detail: ctx.diff === null || ctx.diff.files === 0 ? "" : `${ctx.diff.files} ${ctx.diff.files === 1 ? "file" : "files"} · +${ctx.diff.additions} ${MINUS}${ctx.diff.deletions}`,
      };
    case "browser":
      return tools.page === null
        ? { target, title: kind.title, detail: tools.statuses.browser.text }
        : { target, title: tools.page.title.trim() === "" ? hostOf(tools.page.url) : `${tools.page.title.trim()} · ${hostOf(tools.page.url)}`, detail: tools.page.url };
    default:
      return { target, title: kind.title, detail: tools.statuses[kind.id].text };
  }
};

export interface NewTabPageProps {
  chat: ActiveChat;
  /** Turns this page into a tab of `kind` (or makes the chat's first tab); returns that tab's id. */
  onChoose: (kind: ToolKind) => string | null;
}

/** The chat's diff totals feed the Changes line; a draft has none (and asks the server nothing). */
export function NewTabPage(props: NewTabPageProps) {
  const meta = useThreadMeta(props.chat.threadId);
  if (props.chat.threadId === null || meta === undefined) return <Launcher {...props} diff={null} branch={null} />;
  return <WithDiff {...props} threadId={meta.id} projectId={meta.projectId} worktree={meta.worktree !== undefined} branch={meta.worktree?.branch ?? null} />;
}

function WithDiff(props: NewTabPageProps & { threadId: string; projectId: string; worktree: boolean; branch: string | null }) {
  const { summary } = useDiffSummary(props.threadId, props.projectId, props.worktree);
  return <Launcher chat={props.chat} onChoose={props.onChoose} diff={summary?.state === "ok" ? summary.totals : null} branch={props.branch} />;
}

type FileResults = { readonly state: "idle" } | { readonly state: "ok"; readonly paths: readonly string[] };

function Launcher({ chat, onChoose, diff, branch }: NewTabPageProps & { diff: DiffTotals | null; branch: string | null }) {
  // The Browser row's `enabled` reads the chat's browser tabs and the cap outside React: this
  // re-renders the list when either changes (a tab closed elsewhere, the cap raised in Settings).
  useBrowserTabRoom(chat.key);
  const tools = useChatTools(chat, diff);
  const project = useProject(chat.projectId);
  const pinned = usePinnedTools();
  const recents = useRecents(chat.key);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<FileResults>({ state: "idle" });
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

  const editorEnabled = SIDE_KINDS.find((k) => k.id === "editor")?.enabled(chat) === true;
  const browserEnabled = SIDE_KINDS.find((k) => k.id === "browser")?.enabled(chat) === true;
  const hasBrowserTab = sideTabsOf(chat.key).some((t) => t.kind === "browser");
  const canOpenUrl = bridge() !== undefined && (hasBrowserTab || browserEnabled);

  const trimmed = query.trim();
  // Another chat's paths are never listed for this one, even before its read resolves.
  useEffect(() => setFiles({ state: "idle" }), [chat.key]);
  // Asked on every query change: projectFiles reuses its list for 30 s, then reads it again, so a
  // file made during a long search still shows up.
  useEffect(() => {
    if (trimmed === "" || !editorEnabled) return;
    let stale = false;
    void projectFiles(chat.key, chat.projectId, chat.threadId).then((r) => {
      if (!stale) setFiles(r.ok ? { state: "ok", paths: r.paths } : { state: "idle" });
    });
    return () => {
      stale = true;
    };
  }, [trimmed, editorEnabled, chat.key, chat.projectId, chat.threadId]);

  const shownKinds = SIDE_KINDS.filter((k) => toolMatches(k.title, trimmed));
  const fileMatches = useMemo(
    () => (trimmed === "" || files.state !== "ok" || !editorEnabled ? [] : matchFiles(files.paths, trimmed, FILE_MATCHES_MAX)),
    [trimmed, files, editorEnabled],
  );
  const url = trimmed === "" ? null : urlOf(trimmed);
  const urlFirst = url !== null && isExplicitUrl(trimmed);

  const ctx = { projectPath: project?.path ?? null, branch, diff };

  const openTool = (kind: SideKind): void => {
    if (!kind.enabled(chat)) return;
    const entry = toolEntry(kind, tools, ctx);
    if (onChoose(kind.id) !== null) recordRecent(chat.key, { ...entry, at: Date.now() });
  };

  const openPath = (path: string): void => {
    if (!editorEnabled) return;
    const existing = sideTabsOf(chat.key).find((t) => t.kind === "editor");
    const tabId = existing?.id ?? onChoose("editor");
    if (tabId === null) return;
    ensureEditorTab(tabId, chat.projectId, chat.threadId);
    openFile(tabId, path);
    activateTab(chat.key, tabId);
    recordRecent(chat.key, { target: { type: "file", path }, title: basename(path), detail: path, at: Date.now() });
  };

  const openUrl = (href: string): void => {
    if (!canOpenUrl) return;
    // A chat with no browser tab gets this page as one; openInBrowser then loads the URL in it.
    if (!hasBrowserTab && onChoose("browser") === null) return;
    openInBrowser(chat.key, chat.projectId, href);
    recordRecent(chat.key, { target: { type: "url", url: href }, title: hostOf(href), detail: href, at: Date.now() });
  };

  const reopen = (entry: RecentEntry): void => {
    const t = entry.target;
    if (t.type === "tool") {
      const kind = SIDE_KINDS.find((k) => k.id === t.kind);
      if (kind !== undefined) openTool(kind);
    } else if (t.type === "file") openPath(t.path);
    else openUrl(t.url);
  };

  // ⌘1…⌘8: the Nth tool, while this page shows and no dialog is over it.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      const index = toolShortcutIndex(e);
      if (index === null || modalDialogOpen()) return;
      const kind = SIDE_KINDS[index];
      if (kind === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      openTool(kind);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /** What ↵ in the field opens: a typed URL, else the first tool, else the first file. */
  const firstTool = shownKinds.find((k) => k.enabled(chat));
  const first = url !== null && canOpenUrl && urlFirst ? "url" : firstTool !== undefined ? "tool" : fileMatches[0] !== undefined ? "file" : url !== null && canOpenUrl ? "url" : null;

  const page = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // The row the keyboard is on; none (null) while the field has it: ↵ then opens the first one.
  const [onRow, setOnRow] = useState(false);
  const marked = (kind: "url" | "tool" | "file", isFirst: boolean): boolean => !onRow && first === kind && isFirst;

  /** ↑ and ↓: from the field through the rows, and back to it above the first. */
  const move = (e: KeyboardEvent<HTMLElement>): void => {
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const rows = [...(page.current?.querySelectorAll<HTMLElement>("[data-launcher-row]") ?? [])];
    const at = rows.findIndex((r) => r === document.activeElement);
    // The first row is already the marked one: ↓ in the field goes to the row after it.
    const from = at === -1 ? rows.findIndex((r) => r.dataset.marked === "true") : at;
    const next = e.key === "ArrowDown" ? Math.min(from + 1, rows.length - 1) : at - 1;
    if (at === -1 && e.key === "ArrowUp") return;
    e.preventDefault();
    if (next < 0) field.current?.focus();
    else rows[next]?.focus();
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Escape" && query !== "") {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (first === "url" && url !== null) openUrl(url);
    else if (first === "tool" && firstTool !== undefined) openTool(firstTool);
    else if (first === "file" && fileMatches[0] !== undefined) openPath(fileMatches[0]);
  };

  const urlRow =
    url === null || !canOpenUrl ? null : (
      <ResultRow testId="side-launcher-url" icon="web" title={`Open ${hostOf(url)} in the Browser`} detail={url} marked={marked("url", true)} onClick={() => openUrl(url)} />
    );

  return (
    <div
      ref={page}
      data-testid="side-new-tab-page"
      className="-ml-4 flex h-full flex-col"
      onKeyDown={move}
      onFocus={(e) => setOnRow(e.target.closest("[data-launcher-row]") !== null)}
      onBlur={() => setOnRow(false)}
    >
      <label className="flex h-13 shrink-0 items-center gap-3 border-b border-sidebar-line px-4.5 text-s3-muted">
        <Icon name="search" aria-hidden />
        <input
          ref={field}
          data-testid={LAUNCHER_SEARCH_TESTID}
          type="search"
          aria-label={SEARCH_PLACEHOLDER}
          placeholder={SEARCH_PLACEHOLDER}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKey}
          className="h-full min-w-0 flex-1 bg-transparent text-ui-md text-text outline-none placeholder:text-s3-muted [&::-webkit-search-cancel-button]:hidden"
        />
      </label>

      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        {urlFirst ? urlRow : null}
        {shownKinds.map((kind) => (
          <ToolRow
            key={kind.id}
            kind={kind}
            chat={chat}
            shortcut={toolShortcutLabel(SIDE_KINDS.indexOf(kind))}
            status={tools.statuses[kind.id]}
            pinned={pinned.includes(kind.id)}
            marked={marked("tool", kind === firstTool)}
            onOpen={() => openTool(kind)}
          />
        ))}

        {trimmed !== "" ? (
          <div data-testid="side-launcher-results" className="flex flex-col gap-0.5">
            {fileMatches.map((path, i) => (
              <ResultRow
                key={path}
                testId="side-launcher-file"
                icon="file"
                title={basename(path)}
                detail={path.slice(0, -basename(path).length)}
                marked={marked("file", i === 0)}
                onClick={() => openPath(path)}
              />
            ))}
            {urlFirst ? null : urlRow}
            {shownKinds.length === 0 && fileMatches.length === 0 && urlRow === null ? (
              <p data-testid="side-launcher-none" className="px-2.5 py-2 text-ui-base text-s3-muted">
                Nothing matches “{trimmed}”
              </p>
            ) : null}
          </div>
        ) : null}

        {trimmed === "" && recents.length > 0 ? (
          <section data-testid="side-recents" aria-label={RECENT_HEADING} className="flex flex-col gap-0.5">
            <h2 className="px-2.5 pt-4 pb-1 text-ui-sm text-s3-muted">{RECENT_HEADING}</h2>
            {recents.map((entry) => (
              <ResultRow
                key={`${entry.target.type}:${entry.detail}:${entry.title}`}
                testId="side-recent"
                icon={iconOfTarget(entry.target)}
                title={entry.title}
                detail={entry.detail}
                trailing={shortAgo(new Date(entry.at).toISOString(), now)}
                onClick={() => reopen(entry)}
              />
            ))}
          </section>
        ) : null}
      </div>

      <div aria-hidden className="flex h-10 shrink-0 items-center gap-4.5 border-t border-sidebar-line px-4.5 text-ui-sm text-s3-muted">
        <span className="flex gap-1.5">
          <span className="text-text">↑↓</span>move
        </span>
        <span className="flex gap-1.5">
          <span className="text-text">↵</span>open
        </span>
      </div>
    </div>
  );
}

/** A row's look: 38 px, highlighted under the pointer, the keyboard, or when ↵ would open it. */
const ROW = "flex h-9.5 w-full min-w-0 items-center gap-3 rounded-lg px-2.5 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60";

function ToolRow({
  kind,
  chat,
  shortcut,
  status,
  pinned,
  marked,
  onOpen,
}: {
  kind: SideKind;
  chat: ActiveChat;
  shortcut: string | null;
  status: { text: string; live: boolean };
  pinned: boolean;
  marked: boolean;
  onOpen: () => void;
}) {
  const enabled = kind.enabled(chat);
  const note = enabled ? undefined : disabledNoteOf(kind, chat);
  const pinLabel = `${pinned ? "Unpin" : "Pin"} ${kind.title}`;
  return (
    <div className="group/tool relative flex shrink-0">
      <button
        type="button"
        data-testid="side-kind-card"
        data-launcher-row=""
        data-marked={marked || undefined}
        data-kind={kind.id}
        aria-disabled={!enabled}
        aria-keyshortcuts={shortcut === null ? undefined : `Meta+${shortcut.slice(COMMAND_GLYPH.length)}`}
        onClick={onOpen}
        // Right padding keeps the note clear of the pin and the key, drawn over the row's end.
        className={cn(ROW, "pr-18", marked && "bg-s3-fill", !enabled && "cursor-not-allowed")}
      >
        <Icon name={kind.icon} className="shrink-0 text-s3-muted" aria-hidden />
        <span className={cn("shrink-0 text-ui-md", enabled ? "text-text" : "text-s3-muted")}>{kind.title}</span>
        <span className="ml-auto flex min-w-0 text-ui-sm text-s3-muted">
          {note !== undefined ? (
            <span data-testid="side-kind-note" className="truncate">
              {note}
            </span>
          ) : status.text === "" ? null : (
            <StatusText status={status} />
          )}
        </span>
      </button>
      {/* Outside the row's button (a button holds no button). */}
      <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center gap-2">
        <button
          type="button"
          data-testid="side-kind-pin"
          data-kind={kind.id}
          aria-label={pinLabel}
          aria-pressed={pinned}
          title={pinned ? "Unpin from the tab bar" : "Pin to the tab bar"}
          onClick={() => {
            togglePinned(kind.id);
            if (!pinned) ensurePinnedTabs(chat);
          }}
          className={cn(
            "pointer-events-auto inline-flex size-6 items-center justify-center rounded-md text-s3-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring",
            pinned || marked ? "opacity-100" : "opacity-0 group-focus-within/tool:opacity-100 group-hover/tool:opacity-100",
          )}
        >
          <Icon name="pin" size="sm" weight={pinned ? "fill" : undefined} aria-hidden />
        </button>
        <kbd data-testid="side-kind-shortcut" className="w-6.5 text-right font-sans text-ui-sm text-s3-muted">
          {shortcut}
        </kbd>
      </span>
    </div>
  );
}

function StatusText({ status }: { status: { text: string; live: boolean } }) {
  return (
    <span data-testid="side-kind-status" data-live={status.live ? "true" : "false"} className="flex min-w-0 items-center gap-1.5">
      {status.live ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-success" /> : null}
      <span className="truncate tabular-nums">{status.text}</span>
    </span>
  );
}

function ResultRow({
  testId,
  icon,
  title,
  detail,
  trailing,
  marked = false,
  onClick,
}: {
  testId: string;
  icon: IconName;
  title: string;
  detail: string;
  trailing?: ReactNode;
  marked?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" data-testid={testId} data-launcher-row="" data-marked={marked || undefined} onClick={onClick} className={cn(ROW, "shrink-0", marked && "bg-s3-fill")}>
      <Icon name={icon} className="shrink-0 text-s3-muted" aria-hidden />
      <span className="max-w-3/4 shrink-0 truncate text-ui-md text-text">{title}</span>
      <span className="min-w-0 truncate text-ui-sm text-s3-muted">{detail}</span>
      {trailing === undefined ? null : <span className="ml-auto shrink-0 text-ui-sm text-s3-muted tabular-nums">{trailing}</span>}
    </button>
  );
}
