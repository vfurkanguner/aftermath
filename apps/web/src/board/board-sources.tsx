import { TRACKER_SOURCES, type TrackerSource } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef } from "react";
import { BOARD_SOURCE_NAME, SourceLogo } from "@/components/source-logos";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useAccounts } from "@/data/accounts";
import { cn } from "@/lib/utils";
import type { BoardSharing } from "./board-presence";
import { clearCardFacets, openTicketImport, setWhose, useCardFacets, type Whose } from "./board-ui-store";

/*
 * UI v2, Goal 3 "Shared board", card 1 (the row under the
 * header): one board for every source's cards. Since the 2026-12-14 design sync the row holds one
 * Import button (Jira's and Linear's logos overlapping, "Import", a caret) instead of the source
 * chips: it asks which tracker, then opens the Import dialog for it. Imported cards keep their
 * source logo and issue key on the card. A shared board adds whose cards show: Everyone, Mine or
 * My agents.
 */

export const SOURCES_COPY = {
  import: "Import",
  importLabel: "Import from Jira or Linear",
  menu: "Import from",
  whose: "Whose cards",
} as const;

export const WHOSE: ReadonlyArray<{ readonly value: Whose; readonly label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "mine", label: "Mine" },
  { value: "agents", label: "My agents" },
];

/** A tracker's item in the Import menu: "Jira", "Linear". */
export const importItemLabel = (tracker: TrackerSource): string => BOARD_SOURCE_NAME[tracker];

/**
 * "Import ▾": Jira's and Linear's logos on 18 px tiles (the theme's small radius), the second 5 px over the first, each ringed
 * in the board's surface (`.btn-line`: a hairline, muted until hovered). The menu asks which tracker.
 */
function ImportButton({ projectId }: { projectId: string }) {
  // The item opens a dialog: the focus goes there, the menu does not take it back.
  const toDialog = useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="board-import"
          aria-label={SOURCES_COPY.importLabel}
          title={SOURCES_COPY.importLabel}
          className={cn(
            "inline-flex h-7 shrink-0 items-center justify-center gap-2 rounded-md pr-2.5 pl-2 text-ui-sm text-text shadow-hairline outline-none transition-colors",
            "hover:bg-sidebar-hover focus-visible:ring-3 focus-visible:ring-ring/50 data-[state=open]:bg-sidebar-hover",
          )}
        >
          <span aria-hidden="true" className="inline-flex items-center">
            {TRACKER_SOURCES.map((s, i) => (
              <SourceLogo key={s} source={s} className={cn("size-4.5 rounded-sm ring-2 ring-surface", i > 0 && "-ml-1.25")} />
            ))}
          </span>
          {SOURCES_COPY.import}
          <Icon name="chevronDown" className="size-3 text-text-muted" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        data-testid="board-import-menu"
        className="w-44"
        onCloseAutoFocus={(e) => {
          if (toDialog.current) e.preventDefault();
          toDialog.current = false;
        }}
      >
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">{SOURCES_COPY.menu}</DropdownMenuLabel>
        {TRACKER_SOURCES.map((s) => (
          <DropdownMenuItem
            key={s}
            data-testid="board-import-source"
            data-source={s}
            onSelect={() => {
              toDialog.current = true;
              openTicketImport(projectId, s);
            }}
            className="text-ui-base"
          >
            <SourceLogo source={s} />
            {importItemLabel(s)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Everyone / Mine / My agents (a shared board only: on a local board every card is mine). */
function WhoseToggle({ projectId, whose }: { projectId: string; whose: Whose }) {
  const accounts = useAccounts();
  return (
    <SegmentedControl
      data-testid="board-whose"
      data-whose={whose}
      aria-label={SOURCES_COPY.whose}
      value={whose}
      onValueChange={(v) =>
        setWhose(
          projectId,
          WHOSE.find((w) => w.value === v)?.value ?? "everyone",
          (accounts ?? []).map((a) => a.id),
        )
      }
      className="h-7 shrink-0"
    >
      {WHOSE.map((w) => (
        <SegmentedControlItem key={w.value} value={w.value} data-testid="board-whose-option" data-whose={w.value} className="h-6 px-2 text-ui-sm">
          {w.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export function BoardSources({
  projectId,
  sharing,
  end,
}: {
  projectId: string;
  sharing: BoardSharing | null;
  /** UI v3 (`.s3-bookmarks`): what the row holds at its far end (the toolbar's "N cards need you"). */
  end?: ReactNode;
}) {
  const facets = useCardFacets(projectId);
  // As the text filter: a board that goes away leaves no Mine / My agents behind for the next time it opens.
  useEffect(() => () => clearCardFacets(projectId), [projectId]);
  return (
    <div data-testid="board-sources" className="flex h-9 min-w-0 items-center gap-1.5 border-b border-sidebar-line px-3.5">
      {sharing !== null ? (
        <>
          <WhoseToggle projectId={projectId} whose={facets.whose} />
          <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-sidebar-line" />
        </>
      ) : null}
      <ImportButton projectId={projectId} />
      {end === undefined ? null : <div className="ml-auto flex min-w-0 items-center">{end}</div>}
    </div>
  );
}
