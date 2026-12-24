import type { DiffTotals } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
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
 * The launcher a new tab starts as (and an empty set shows): the "Open" page (owner design,
 * 2026-12-15). A search field for a tool, a file of the chat's checkout or a URL; a grid of tool
 * cards, each with its ⌘1…⌘8 key and one live line about the chat; what was opened from here
 * lately; and pinning, which keeps a tool as a tab in the strip.
 */

export const NEW_TAB_HEADING = "Open";
export const NEW_TAB_SCOPE = "for this thread";
export const SEARCH_PLACEHOLDER = "Open a tool, file or URL";
export const RECENT_HEADING = "Recently opened";
export const PIN_HINT = "Pin a tool to keep it in the tab bar";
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
      return { target, title: tools.shell ?? kind.title, detail: ctx.projectPath ?? tools.statuses.terminal.text };
    case "changes":
      return {
        target,
        title: ctx.branch === null ? kind.title : `${kind.title} on ${ctx.branch}`,
        detail: ctx.diff === null || ctx.diff.files === 0 ? tools.statuses.changes.text : `${ctx.diff.files} ${ctx.diff.files === 1 ? "file" : "files"} · +${ctx.diff.additions} ${MINUS}${ctx.diff.deletions}`,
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
  // The Browser card's `enabled` reads the chat's browser tabs and the cap outside React: this
  // re-renders the grid when either changes (a tab closed elsewhere, the cap raised in Settings).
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

  // ⌘1…⌘8: the Nth card, while this page shows and no dialog is over it.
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

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Escape" && query !== "") {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    const tool = shownKinds.find((k) => k.enabled(chat));
    if (url !== null && canOpenUrl && urlFirst) openUrl(url);
    else if (tool !== undefined) openTool(tool);
    else if (fileMatches[0] !== undefined) openPath(fileMatches[0]);
    else if (url !== null) openUrl(url);
  };

  const urlRow =
    url === null || !canOpenUrl ? null : (
      <ResultRow testId="side-launcher-url" icon="web" title={`Open ${hostOf(url)} in the Browser`} detail={url} onClick={() => openUrl(url)} />
    );

  return (
    <div data-testid="side-new-tab-page" className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-ui-lg font-semibold text-text">{NEW_TAB_HEADING}</h2>
        <span className="text-ui-sm text-text-muted">{NEW_TAB_SCOPE}</span>
      </div>

      <InputGroup className="h-9 rounded-lg bg-surface shadow-none">
        <InputGroupAddon className="pl-3">
          <Icon name="search" size="sm" aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          data-testid={LAUNCHER_SEARCH_TESTID}
          type="search"
          aria-label={SEARCH_PLACEHOLDER}
          placeholder={SEARCH_PLACEHOLDER}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKey}
          className="px-1 text-ui-sm [&::-webkit-search-cancel-button]:hidden"
        />
        <InputGroupAddon align="inline-end" className="pr-2">
          <KbdGroup aria-hidden>
            <Kbd>{COMMAND_GLYPH}</Kbd>
            <Kbd>K</Kbd>
          </KbdGroup>
        </InputGroupAddon>
      </InputGroup>

      {urlFirst ? urlRow : null}

      {shownKinds.length > 0 ? (
        <div className="grid grid-cols-2 gap-2">
          {shownKinds.map((kind) => (
            <ToolCard
              key={kind.id}
              kind={kind}
              chat={chat}
              shortcut={toolShortcutLabel(SIDE_KINDS.indexOf(kind))}
              status={tools.statuses[kind.id]}
              pinned={pinned.includes(kind.id)}
              onOpen={() => openTool(kind)}
            />
          ))}
        </div>
      ) : null}

      {trimmed !== "" ? (
        <div data-testid="side-launcher-results" className="flex flex-col">
          {fileMatches.map((path) => (
            <ResultRow key={path} testId="side-launcher-file" icon="file" title={basename(path)} detail={path} onClick={() => openPath(path)} />
          ))}
          {urlFirst ? null : urlRow}
          {shownKinds.length === 0 && fileMatches.length === 0 && urlRow === null ? (
            <p data-testid="side-launcher-none" className="px-2 py-1 text-ui-sm text-text-muted">
              Nothing matches “{trimmed}”
            </p>
          ) : null}
        </div>
      ) : null}

      {trimmed === "" && recents.length > 0 ? (
        <section data-testid="side-recents" aria-label={RECENT_HEADING} className="flex flex-col gap-1">
          <div className="flex items-center justify-between px-2 text-ui-sm text-text-muted">
            <span>{RECENT_HEADING}</span>
            <Icon name="clock" size="sm" aria-hidden />
          </div>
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

      <p data-testid="side-pin-hint" className="mt-auto flex items-center gap-2 pt-2 text-ui-sm text-text-muted">
        <Icon name="pin" size="sm" aria-hidden />
        {PIN_HINT}
      </p>
    </div>
  );
}

function ToolCard({
  kind,
  chat,
  shortcut,
  status,
  pinned,
  onOpen,
}: {
  kind: SideKind;
  chat: ActiveChat;
  shortcut: string | null;
  status: { text: string; live: boolean };
  pinned: boolean;
  onOpen: () => void;
}) {
  const enabled = kind.enabled(chat);
  const note = enabled ? undefined : disabledNoteOf(kind, chat);
  const pinLabel = `${pinned ? "Unpin" : "Pin"} ${kind.title}`;
  return (
    <div className="group/tool relative">
      <button
        type="button"
        data-testid="side-kind-card"
        data-kind={kind.id}
        aria-disabled={!enabled}
        aria-keyshortcuts={shortcut === null ? undefined : `Meta+${shortcut.slice(COMMAND_GLYPH.length)}`}
        onClick={onOpen}
        className={cn(
          "flex w-full flex-col items-start gap-4 rounded-xl border border-border bg-surface p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
          enabled ? "text-text hover:bg-surface-2" : "cursor-not-allowed text-text-muted opacity-70",
        )}
      >
        <span className="flex h-5 w-full items-center">
          <Icon name={kind.icon} className="text-text-muted" aria-hidden />
        </span>
        <span className="flex min-w-0 max-w-full flex-col gap-0.5">
          <span className="text-ui-md font-medium">{kind.title}</span>
          {note !== undefined ? (
            <span data-testid="side-kind-note" className="text-ui-sm text-text-muted">{note}</span>
          ) : (
            <StatusLine status={status} />
          )}
        </span>
      </button>
      {/* Outside the card's button (a button holds no button): the pin and the key chip, top right. */}
      <span className="absolute top-3 right-3 flex items-center gap-1">
        <button
          type="button"
          data-testid="side-kind-pin"
          data-kind={kind.id}
          aria-label={pinLabel}
          aria-pressed={pinned}
          title={pinLabel}
          onClick={() => {
            togglePinned(kind.id);
            if (!pinned) ensurePinnedTabs(chat);
          }}
          className={cn(
            "inline-flex size-5 items-center justify-center rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring",
            pinned ? "opacity-100" : "opacity-0 group-hover/tool:opacity-100 focus-visible:opacity-100",
          )}
        >
          <Icon name="pin" size="sm" weight={pinned ? "fill" : undefined} aria-hidden />
        </button>
        {shortcut === null ? null : (
          <Kbd data-testid="side-kind-shortcut" className="pointer-events-none">
            {shortcut}
          </Kbd>
        )}
      </span>
    </div>
  );
}

function StatusLine({ status }: { status: { text: string; live: boolean } }) {
  return (
    <span data-testid="side-kind-status" data-live={status.live ? "true" : "false"} className="flex min-w-0 items-center gap-1.5 text-ui-sm text-text-muted">
      {status.live ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-text-muted" /> : null}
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
  onClick,
}: {
  testId: string;
  icon: IconName;
  title: string;
  detail: string;
  trailing?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Icon name={icon} className="shrink-0 text-text-muted" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui-md text-text">{title}</span>
        <span className="truncate font-mono text-ui-xs text-text-muted">{detail}</span>
      </span>
      {trailing === undefined ? null : <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{trailing}</span>}
    </button>
  );
}
