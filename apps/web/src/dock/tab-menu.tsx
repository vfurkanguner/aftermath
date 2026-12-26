import { accountLabel, type DockPanelParams } from "@aftermath/contracts";
import { type FormEvent, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { useAccounts } from "@/data/accounts";
import { getProjectMeta, getThreadMeta, rename, setThreadAccount, useFirstProjectId, useThreadMeta } from "@/data/store";
import { revealInSidebar } from "@/shell/sidebar-reveal";
import { useTerminalExited, useTerminalFailed } from "@/terminal/terminal-client";
import { getDockApi, newChatInGroup, panelParams } from "./dock-store";
import { type ShortcutId, formatShortcut } from "./shortcuts";
import {
  clearTerminalTab,
  closeAllInGroup,
  closeTab,
  closeTabs,
  isPanelPinned,
  killTerminalTab,
  moveTab,
  moveTabToGroup,
  moveTabToNewGroup,
  reopenClosedTab,
  renameTerminalTab,
  setTabPinned,
  tabPlace,
  useClosedTabCount,
  useDockLayoutVersion,
} from "./tab-actions";
import { bulkCloseIndexes, moveIndex } from "./tab-order";

/*
 * UI 6: the dock tab menu (right click, Shift+F10 / the Menu key on the focused tab, and the tab's
 * "…") and the group's menu (a right click on the empty strip after the tabs). The UI 0
 * `ContextMenu` look: an `Icon` per item, the keys on the right, separators between groups,
 * and a disabled item says why on hover.
 */

/** The keys of a shortcut, one `Kbd` per glyph, on the item's right. */
function Keys({ id }: { id: ShortcutId }) {
  return (
    <ContextMenuShortcut>
      <KbdGroup>
        {/* A shortcut never repeats a glyph (`⌘⇧T`, `⌘⌥←`). */}
        {[...formatShortcut(id)].map((glyph) => (
          <Kbd key={glyph}>{glyph}</Kbd>
        ))}
      </KbdGroup>
    </ContextMenuShortcut>
  );
}

interface EntryProps {
  readonly testId: string;
  readonly icon: IconName;
  readonly label: string;
  readonly onSelect: () => void;
  /** Why it cannot run now; the item is disabled when set. */
  readonly disabledReason?: string | null;
  readonly shortcut?: ShortcutId;
  readonly destructive?: boolean;
}

/** `disabled` and its reason, from a reason or `null` (enabled). */
const unless = (reason: string | null | undefined): { disabled: boolean; disabledReason?: string } =>
  reason === null || reason === undefined ? { disabled: false } : { disabled: true, disabledReason: reason };

function Entry({ testId, icon, label, onSelect, disabledReason, shortcut, destructive }: EntryProps) {
  return (
    <ContextMenuItem
      data-testid={testId}
      {...unless(disabledReason)}
      variant={destructive === true ? "destructive" : "default"}
      onSelect={onSelect}
    >
      <Icon name={icon} />
      {label}
      {shortcut === undefined ? null : <Keys id={shortcut} />}
    </ContextMenuItem>
  );
}

/** A tab's name as a menu shows it (the "Move to group" list names a group by its shown tab). */
const tabName = (p: DockPanelParams | null): string => {
  switch (p?.kind) {
    case "thread":
      return getThreadMeta(p.threadId)?.title ?? "New thread";
    case "draft":
      return "New thread";
    case "terminal":
      return p.title ?? "Terminal";
    case "board":
      return getProjectMeta(p.projectId)?.name ?? "Board";
    case "scm":
      return "Git";
    case "usage":
      return "Usage";
    case "scheduled":
      return "Automations";
    case "from-terminal":
      return "From terminal";
    case "docs":
      return "Docs";
    case "prs":
      return "Git";
    case "skills":
      return "Skills";
    case "plugins":
      return "Plugins";
    case "artifacts":
      return "Artifacts";
    case "account-terminal":
      return "Account";
    default:
      return "Tab";
  }
};

/* ---- Rename ---- */

let renaming: string | null = null;
const renameListeners = new Set<() => void>();
const setRenaming = (panelId: string | null): void => {
  renaming = panelId;
  for (const l of renameListeners) l();
};
/** Opens the Rename dialog on the active tab; `false` when that tab has no name of its own to change. */
export const renameActiveTab = (): boolean => {
  const active = getDockApi()?.activePanel;
  const kind = panelParams(active)?.kind;
  if (active === undefined || (kind !== "thread" && kind !== "terminal")) return false;
  setRenaming(active.id);
  return true;
};
const subscribeRenaming = (cb: () => void): (() => void) => {
  renameListeners.add(cb);
  return () => renameListeners.delete(cb);
};

/**
 * The one Rename dialog of the dock (mounted by `DockArea`, outside every tab, so its clicks never
 * reach a tab's own handlers): a chat's title goes to the server, a terminal's name to its params.
 */
export function RenameTabDialogHost() {
  const panelId = useSyncExternalStore(subscribeRenaming, () => renaming);
  const p = panelId === null ? null : panelParams(getDockApi()?.getPanel(panelId));
  const open = panelId !== null && (p?.kind === "thread" || p?.kind === "terminal");
  // A tab closed while its dialog is up leaves nothing to rename.
  useEffect(() => {
    if (panelId !== null && !open) setRenaming(null);
  }, [panelId, open]);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setRenaming(null))}>
      <DialogContent data-testid="rename-tab-dialog" className="sm:max-w-md">
        {/* Keyed by tab: each rename starts from that tab's own name. */}
        {open ? <RenameForm key={panelId} panelId={panelId} params={p} /> : null}
      </DialogContent>
    </Dialog>
  );
}

const RENAME_INVALID = "That name cannot be used.";
const RENAME_FAILED = "Could not rename the thread. Try again.";

function RenameForm({ panelId, params: p }: { panelId: string; params: DockPanelParams | null }) {
  const [value, setValue] = useState(() => tabName(p));
  /** Why the last rename did not take, shown under the field; the dialog stays open. */
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = (): void => setRenaming(null);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy) return;
    if (p?.kind === "terminal") {
      renameTerminalTab(panelId, value);
      close();
      return;
    }
    if (p?.kind !== "thread") return close();
    setBusy(true);
    let result: Awaited<ReturnType<typeof rename>> | "threw";
    try {
      result = await rename(p.threadId, value);
    } catch {
      result = "threw";
    } finally {
      setBusy(false);
    }
    if (result === "ok") close();
    else setProblem(result === "invalid" ? RENAME_INVALID : RENAME_FAILED);
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{p?.kind === "terminal" ? "Rename terminal" : "Rename thread"}</DialogTitle>
        <DialogDescription>
          {p?.kind === "terminal" ? "Leave it empty for the default name." : "The sidebar shows the new name too."}
        </DialogDescription>
      </DialogHeader>
      <Input
        data-testid="rename-tab-input"
        aria-label="Name"
        aria-invalid={problem === RENAME_INVALID ? true : undefined}
        autoFocus
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setValue(e.currentTarget.value);
          setProblem(null);
        }}
      />
      {problem === null ? null : (
        <p data-testid="rename-tab-invalid" role="alert" className="text-ui-sm text-danger-text">
          {problem}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button type="submit" data-testid="rename-tab-save" disabled={busy}>
          Rename
        </Button>
      </DialogFooter>
    </form>
  );
}

/* ---- The tab menu ---- */

const REASON = {
  noOthers: "No other unpinned tab in this group",
  noRight: "No unpinned tab to the right",
  allPinned: "Every tab here is pinned",
  first: "Already the first tab",
  last: "Already the last tab",
  pinnedLine: "Pinned tabs stay left of the others",
  onlyTab: "It is the only tab in this group",
  oneGroup: "There is no other group",
  exited: "The shell has ended",
  opening: "The shell is still starting",
  failed: "The shell could not start",
  busy: "Stop the running turn first",
  hidden: "This thread is not listed in the sidebar",
  oneAccount: "No other account of this agent",
} as const;

/** The "Move left / right" item's reason, `null` when it can move. */
const moveReason = (pinned: readonly boolean[], at: number, step: -1 | 1): string | null => {
  if (moveIndex(pinned, at, step) !== null) return null;
  const to = at + step;
  if (to < 0) return REASON.first;
  if (to >= pinned.length) return REASON.last;
  return REASON.pinnedLine;
};

/** Kind items for a chat: Rename, Copy thread ID, Reveal in sidebar, Move to account. */
function ChatItems({ panelId, threadId }: { panelId: string; threadId: string }) {
  const thread = useThreadMeta(threadId);
  const accounts = useAccounts();
  const ofKind = (accounts ?? []).filter((a) => thread !== undefined && a.kind === thread.agent);
  const running = thread !== undefined && thread.status !== "idle";
  return (
    <>
      <Entry testId="tab-menu-rename" icon="edit" label="Rename…" onSelect={() => setRenaming(panelId)} />
      {/*
        * No "Copy link to thread": nothing opens a thread from a URL yet (the app registers no
        * scheme; `aftermath://` is the phone pairing link only), so the ID is what can be shared.
        * No "Open in a new window" either: a chat cannot have a window of its own yet.
        */}
      <Entry
        testId="tab-menu-copy-id"
        icon="copy"
        label="Copy thread ID"
        onSelect={() => void navigator.clipboard?.writeText(threadId)}
      />
      <Entry
        testId="tab-menu-reveal"
        icon="locate"
        label="Reveal in sidebar"
        disabledReason={thread?.hidden === true ? REASON.hidden : null}
        onSelect={() => {
          if (thread === undefined) return;
          revealInSidebar({
            kind: "thread",
            projectId: thread.projectId,
            threadId,
            ...(thread.parentThreadId === null ? {} : { parentThreadId: thread.parentThreadId }),
          });
        }}
      />
      {thread === undefined || accounts === null ? null : (
        <ContextMenuSub>
          <ContextMenuSubTrigger
            data-testid="tab-menu-account"
            {...unless(running ? REASON.busy : ofKind.length < 2 ? REASON.oneAccount : null)}
          >
            <Icon name="account" />
            Move to account
          </ContextMenuSubTrigger>
          <ContextMenuSubContent data-testid="tab-menu-account-list">
            {ofKind.map((a) => (
              <ContextMenuItem
                key={a.id}
                data-testid="tab-menu-account-item"
                data-account-id={a.id}
                {...unless(a.id === thread.accountId ? "The thread is on this account" : null)}
                onSelect={() => void setThreadAccount(threadId, a.id)}
              >
                {a.id === thread.accountId ? <Icon name="check" /> : <span className="size-icon-md shrink-0" />}
                {accountLabel(a)}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
    </>
  );
}

/** Kind items for a terminal: Rename, Clear, Kill. A shell that ends while the menu is open greys them. */
function TerminalItems({ panelId, opening }: { panelId: string; opening: boolean }) {
  const exited = useTerminalExited(panelId);
  const failed = useTerminalFailed(panelId);
  const reason = exited ? REASON.exited : failed ? REASON.failed : opening ? REASON.opening : null;
  return (
    <>
      <Entry testId="tab-menu-rename" icon="edit" label="Rename…" onSelect={() => setRenaming(panelId)} />
      <Entry testId="tab-menu-clear" icon="clear" label="Clear" disabledReason={reason} onSelect={() => clearTerminalTab(panelId)} />
      <Entry
        testId="tab-menu-kill"
        icon="power"
        label="Kill"
        destructive
        disabledReason={reason}
        onSelect={() => killTerminalTab(panelId)}
      />
    </>
  );
}

/** The kind's own items, after the shared ones; `null` when the kind has none. */
function kindItems(panelId: string, p: DockPanelParams | null): ReactNode {
  switch (p?.kind) {
    case "thread":
      return <ChatItems panelId={panelId} threadId={p.threadId} />;
    case "terminal":
      return <TerminalItems panelId={panelId} opening={p.terminalId === undefined} />;
    case "board":
      return (
        <Entry testId="tab-menu-reveal" icon="locate" label="Reveal in sidebar" onSelect={() => revealInSidebar({ kind: "board", projectId: p.projectId })} />
      );
    case "scm":
      return (
        <Entry testId="tab-menu-reveal" icon="locate" label="Reveal in sidebar" onSelect={() => revealInSidebar({ kind: "project", projectId: p.projectId })} />
      );
    // No "usage": Usage has no place in the sidebar (the status bar's "Used" chip opens it).
    // No "settings": Settings is a modal now, and a saved Settings panel is dropped on restore
    // (`RetiredPanel`), so no Settings tab is ever there to reveal.
    default:
      return null;
  }
}

/**
 * The tab menu. Its items are a component of their own inside the content: Radix mounts that only
 * while the menu is open, so they read the dock when it opens (never the tab's last render: a
 * right click re-renders no tab), and again on every layout change while it stays open.
 */
export function TabMenuContent({ panelId, onCloseAutoFocus }: { panelId: string; onCloseAutoFocus: (e: Event) => void }) {
  return (
    <ContextMenuContent data-testid="tab-menu" data-panel-id={panelId} onCloseAutoFocus={onCloseAutoFocus}>
      <TabMenuItems panelId={panelId} />
    </ContextMenuContent>
  );
}

/** Where the tab is, its group's pins and the other groups, as the dock has them now. */
function TabMenuItems({ panelId }: { panelId: string }) {
  useDockLayoutVersion();
  const place = tabPlace(panelId);
  const api = getDockApi();
  const panel = api?.getPanel(panelId);
  if (place === null || api === null || panel === undefined) return null;
  const p = panelParams(panel);
  const pinned = isPanelPinned(panel);
  const { index, pinned: flags } = place;
  const none = (mode: "others" | "right" | "all"): boolean => bulkCloseIndexes(flags, index, mode).length === 0;
  const otherGroups = api.groups.filter((g) => g.id !== place.groupId);
  const onlyTab = flags.length < 2;
  const kind = kindItems(panelId, p);
  return (
    <>
      <Entry testId="tab-menu-close" icon="close" label="Close" shortcut="close-tab" onSelect={() => closeTab(panelId)} />
      <Entry testId="tab-menu-close-others" icon="close" label="Close others" disabledReason={none("others") ? REASON.noOthers : null} onSelect={() => closeTabs(panelId, "others")} />
      <Entry testId="tab-menu-close-right" icon="close" label="Close tabs to the right" disabledReason={none("right") ? REASON.noRight : null} onSelect={() => closeTabs(panelId, "right")} />
      <Entry testId="tab-menu-close-all" icon="close" label="Close all in this group" disabledReason={none("all") ? REASON.allPinned : null} onSelect={() => closeTabs(panelId, "all")} />
      <ContextMenuSeparator />
      <Entry testId="tab-menu-move-left" icon="arrowLeft" label="Move left" shortcut="move-tab-left" disabledReason={moveReason(flags, index, -1)} onSelect={() => moveTab(panelId, -1)} />
      <Entry testId="tab-menu-move-right" icon="arrowRight" label="Move right" shortcut="move-tab-right" disabledReason={moveReason(flags, index, 1)} onSelect={() => moveTab(panelId, 1)} />
      <ContextMenuSub>
        <ContextMenuSubTrigger data-testid="tab-menu-new-group" {...unless(onlyTab ? REASON.onlyTab : null)}>
          <Icon name="duplicate" />
          Move to new group
        </ContextMenuSubTrigger>
        {/* No key hints: ⌘\ and ⌘⇧\ open a new chat in a split, they do not move this tab. */}
        <ContextMenuSubContent>
          <Entry testId="tab-menu-new-group-right" icon="sidePanel" label="Right" onSelect={() => moveTabToNewGroup(panelId, "right")} />
          <Entry testId="tab-menu-new-group-down" icon="bottomPanel" label="Down" onSelect={() => moveTabToNewGroup(panelId, "below")} />
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSub>
        <ContextMenuSubTrigger
          data-testid="tab-menu-to-group"
          {...unless(otherGroups.length === 0 ? REASON.oneGroup : null)}
        >
          <Icon name="arrowRight" />
          Move to group
        </ContextMenuSubTrigger>
        <ContextMenuSubContent data-testid="tab-menu-group-list">
          {otherGroups.map((g) => (
            <ContextMenuItem key={g.id} data-testid="tab-menu-group-item" data-group-id={g.id} onSelect={() => moveTabToGroup(panelId, g.id)}>
              <span className="tabular-nums text-text-muted">{place.groupIds.indexOf(g.id) + 1}</span>
              <span className="min-w-0 truncate">{tabName(panelParams(g.activePanel))}</span>
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSeparator />
      <Entry
        testId="tab-menu-pin"
        icon={pinned ? "unpin" : "pin"}
        label={pinned ? "Unpin tab" : "Pin tab"}
        onSelect={() => setTabPinned(panelId, !pinned)}
      />
      {kind === null ? null : (
        <>
          <ContextMenuSeparator />
          {kind}
        </>
      )}
    </>
  );
}

/* ---- The group menu ---- */

/**
 * The group's menu, on its empty strip and on the strip's "…" (Tab actions): New chat, Reopen
 * closed tab, Close all. `onCloseAutoFocus` and `onInteractOutside` let the "…" take focus back
 * unless a click elsewhere closed the menu.
 */
export function GroupMenuContent({
  groupId,
  onCloseAutoFocus,
  onInteractOutside,
}: {
  groupId: string;
  onCloseAutoFocus?: (e: Event) => void;
  onInteractOutside?: () => void;
}) {
  return (
    <ContextMenuContent data-testid="group-menu" data-group-id={groupId} onCloseAutoFocus={onCloseAutoFocus} onInteractOutside={onInteractOutside}>
      <GroupMenuItems groupId={groupId} />
    </ContextMenuContent>
  );
}

/** Mounted only while open (as `TabMenuItems`): the group's tabs as they are now. */
function GroupMenuItems({ groupId }: { groupId: string }) {
  useDockLayoutVersion();
  const closedCount = useClosedTabCount();
  const fallback = useFirstProjectId();
  const group = getDockApi()?.getGroup(groupId);
  const flags = group?.panels.map(isPanelPinned) ?? [];
  const noneToClose = bulkCloseIndexes(flags, -1, "all").length === 0;
  return (
    <>
      <Entry testId="group-menu-new-chat" icon="add" label="New thread" shortcut="new-tab" onSelect={() => newChatInGroup(groupId, fallback)} />
      <Entry
        testId="group-menu-reopen"
        icon="undo"
        label="Reopen closed tab"
        shortcut="reopen-tab"
        disabledReason={closedCount === 0 ? "No closed tab to reopen" : null}
        onSelect={() => void reopenClosedTab()}
      />
      <ContextMenuSeparator />
      <Entry
        testId="group-menu-close-all"
        icon="close"
        label="Close all in this group"
        disabledReason={noneToClose ? (flags.length === 0 ? "No tab in this group" : REASON.allPinned) : null}
        onSelect={() => closeAllInGroup(groupId)}
      />
    </>
  );
}
