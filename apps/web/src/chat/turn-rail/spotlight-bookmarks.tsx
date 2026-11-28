import { type Bookmark, SEARCH_GROUP_LIMIT } from "@aftermath/contracts";
import { type PointerEvent, useEffect, useMemo, useState } from "react";
import { CommandGroup } from "@/components/ui/command";
import { listBookmarks } from "@/data/bookmarks";
import { useWorkspace } from "@/data/store";
import { matchScore } from "@/spotlight/commands";
import { type OpenOptions, openTurnTarget } from "@/spotlight/openers";
import { ResultRow } from "@/spotlight/result-row";

/*
 * Spotlight's "Bookmarks" group (phase 10, spec §11.7). The bookmarks are read once, when the
 * dialog opens; a typed query filters them locally with the commands'
 * matcher, so no request leaves on a keystroke. A bookmark whose thread is gone from the workspace
 * (deleted after the list was read) is not shown. Enter closes the dialog, opens the thread, waits
 * until its view holds the turn, and reveals it.
 */

const HEADING = "Bookmarks";
const ROW_PREFIX = "bookmark:";

/*
 * The dialog shows the group in one of two places (after Recent threads on an empty query, after
 * Commands on a typed one), so typing the first character remounts it. The list read on open is
 * shared by the mounted groups and dropped once none is mounted (the dialog closed), so that
 * remount sends no request and the next open reads afresh.
 */
let shared: Promise<ReadonlyArray<Bookmark>> | null = null;
let holders = 0;

const holdList = (): Promise<ReadonlyArray<Bookmark>> => {
  holders += 1;
  shared ??= listBookmarks();
  return shared;
};

const releaseList = (): void => {
  holders -= 1;
  // After the commit: a group remounted in the same commit holds it again first.
  queueMicrotask(() => {
    if (holders === 0) shared = null;
  });
};

export function BookmarksGroup({
  query,
  pick,
  options,
  onRowPointerDown,
}: {
  /** The input with any prefix stripped; empty on an empty query. */
  query: string;
  /** The dialog's close-then-run: the action runs once the dialog has closed and given focus back. */
  pick: (action: () => void) => void;
  /** The dialog's open options at pick time (⌘Enter / ⌘-click: to the right). */
  options: () => OpenOptions;
  /** The dialog's row pointer-down, which records ⌘ for a click. */
  onRowPointerDown: (e: PointerEvent<HTMLDivElement>) => void;
}) {
  const workspace = useWorkspace();
  const [bookmarks, setBookmarks] = useState<ReadonlyArray<Bookmark> | null>(null);

  useEffect(() => {
    let live = true;
    void holdList().then((list) => {
      if (live) setBookmarks(list);
    });
    return () => {
      live = false;
      releaseList();
    };
  }, []);

  const projectNames = useMemo(
    () => new Map((workspace?.projects ?? []).map((e) => [e.project.id, e.project.name] as const)),
    [workspace],
  );
  /** Live thread titles: a renamed thread shows (and matches) its current title. */
  const titles = useMemo(
    () => new Map((workspace?.projects ?? []).flatMap((e) => e.threads.map((t) => [t.id, t.title] as const))),
    [workspace],
  );

  const shown = useMemo(() => {
    const present = (bookmarks ?? []).flatMap((b) => {
      const title = titles.get(b.threadId);
      return title === undefined ? [] : [{ ...b, threadTitle: title }];
    });
    if (query.trim() === "") return present.slice(0, SEARCH_GROUP_LIMIT);
    return present
      .map((bookmark, order) => ({ bookmark, order, score: matchScore(query, `${bookmark.threadTitle} ${bookmark.preview}`) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, SEARCH_GROUP_LIMIT)
      .map((m) => m.bookmark);
  }, [bookmarks, titles, query]);

  if (shown.length === 0) return null;
  return (
    <CommandGroup data-testid="spotlight-group-bookmarks" heading={HEADING}>
      {shown.map((bookmark) => (
        <ResultRow
          key={`${bookmark.threadId}:${bookmark.turnId}`}
          value={`${ROW_PREFIX}${bookmark.threadId}:${bookmark.turnId}`}
          kind="turn"
          title={bookmark.threadTitle}
          projectName={projectNames.get(bookmark.projectId)}
          snippet={bookmark.preview.length > 0 ? [{ text: bookmark.preview, hit: false }] : undefined}
          onPointerDown={onRowPointerDown}
          onSelect={() => {
            const opts = options();
            pick(() => openTurnTarget(bookmark.threadId, bookmark.turnId, bookmark.projectId, opts));
          }}
        />
      ))}
    </CommandGroup>
  );
}
