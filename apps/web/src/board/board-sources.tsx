import { BOARD_COLUMNS, CARD_SOURCES, type CardSourceId } from "@aftermath/contracts";
import { useEffect } from "react";
import { BOARD_SOURCE_NAME, SourceGlyph } from "@/components/source-logos";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useAccounts } from "@/data/accounts";
import { useBoardSelect } from "@/data/board";
import { cn } from "@/lib/utils";
import type { BoardSharing } from "./board-presence";
import { type CardFacets, clearCardFacets, setWhose, sourceCounts, toggleSource, useCardFacets, type Whose } from "./board-ui-store";

/*
 * UI v2, Goal 3 "Shared board", card 1 (`docs/design/ui-v2/Board.dc.html`, the row under the
 * header): one board for every source's cards, no source tabs. Each source is a chip with its
 * real logo and how many cards it has ("Aftermath 8 · Jira 4 · Linear 3"); a chip turned off hides
 * that source's cards. "+ Source" names the trackers the board has no cards from yet. A shared
 * board adds whose cards show: Everyone, Mine or My agents.
 */

export const SOURCES_COPY = {
  group: "Sources",
  add: "Source",
  addLabel: "Add a source",
  /** A tracker in the "+ Source" menu: its cards come in once it is connected. */
  connect: (name: string) => `${name}: connect it for your organization to bring its cards in`,
  whose: "Whose cards",
} as const;

export const WHOSE: ReadonlyArray<{ readonly value: Whose; readonly label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "mine", label: "Mine" },
  { value: "agents", label: "My agents" },
];

/** "Aftermath, 8 cards" (what assistive tech hears for a chip; `aria-pressed` says whether it shows). */
export const sourceChipLabel = (source: CardSourceId, count: number): string =>
  `${BOARD_SOURCE_NAME[source]}, ${count} card${count === 1 ? "" : "s"}`;

/**
 * The chips the row shows: Aftermath always (the board's own cards), a tracker once the board has
 * a card from it, or while it is turned off (so it can be turned back on).
 */
export const shownSources = (counts: Readonly<Record<CardSourceId, number>>, f: CardFacets): CardSourceId[] =>
  CARD_SOURCES.filter((s) => s === "aftermath" || counts[s] > 0 || f.hidden.has(s));

const EMPTY_COUNTS = "0,0,0";

/** The board's cards per source, read live (one string, so the row re-renders only on a change). */
function useSourceCounts(projectId: string): Record<CardSourceId, number> {
  const key = useBoardSelect(projectId, (lists, card) => {
    const counts = sourceCounts(
      BOARD_COLUMNS.flatMap((c) => lists[c]),
      card,
    );
    return CARD_SOURCES.map((s) => counts[s]).join(",");
  });
  const [aftermath = 0, jira = 0, linear = 0] = (key || EMPTY_COUNTS).split(",").map(Number);
  return { aftermath, jira, linear };
}

function SourceChip({ projectId, source, count, on }: { projectId: string; source: CardSourceId; count: number; on: boolean }) {
  return (
    <button
      type="button"
      data-testid="board-source"
      data-source={source}
      data-count={count}
      aria-pressed={on}
      aria-label={sourceChipLabel(source, count)}
      title={on ? `Hide ${BOARD_SOURCE_NAME[source]} cards` : `Show ${BOARD_SOURCE_NAME[source]} cards`}
      onClick={() => toggleSource(projectId, source)}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-2 rounded-md px-2.5 text-ui-sm outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
        on ? "bg-sidebar-hover text-text shadow-hairline" : "text-text-muted hover:bg-sidebar-hover",
      )}
    >
      <SourceGlyph source={source} className={on ? undefined : "opacity-50"} />
      {BOARD_SOURCE_NAME[source]}
      <span className="font-mono text-ui-xs text-text-muted tabular-nums">{count}</span>
    </button>
  );
}

/** "+ Source": the trackers with no chip yet; each says how its cards come in. */
function AddSource({ missing }: { missing: readonly CardSourceId[] }) {
  if (missing.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="board-source-add"
          aria-label={SOURCES_COPY.addLabel}
          className="h-7 gap-1.5 px-2 text-ui-sm font-normal text-text-muted"
        >
          <Icon name="add" aria-hidden="true" />
          {SOURCES_COPY.add}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid="board-source-menu" align="start" className="max-w-72">
        {missing.map((s) => (
          <DropdownMenuItem key={s} data-testid="board-source-option" data-source={s} disabled className="text-ui-base">
            <SourceGlyph source={s} />
            <span className="whitespace-normal">{SOURCES_COPY.connect(BOARD_SOURCE_NAME[s])}</span>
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

export function BoardSources({ projectId, sharing }: { projectId: string; sharing: BoardSharing | null }) {
  const facets = useCardFacets(projectId);
  // As the text filter: a board that goes away leaves no chip turned off for the next time it opens.
  useEffect(() => () => clearCardFacets(projectId), [projectId]);
  const counts = useSourceCounts(projectId);
  const shown = shownSources(counts, facets);
  const missing = CARD_SOURCES.filter((s) => !shown.includes(s));
  return (
    <div data-testid="board-sources" className="flex flex-wrap items-center gap-1.5 px-4 pb-3">
      <div role="group" aria-label={SOURCES_COPY.group} className="flex flex-wrap items-center gap-1.5">
        {shown.map((s) => (
          <SourceChip key={s} projectId={projectId} source={s} count={counts[s]} on={!facets.hidden.has(s)} />
        ))}
        <AddSource missing={missing} />
      </div>
      {sharing !== null ? (
        <>
          <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-sidebar-line" />
          <WhoseToggle projectId={projectId} whose={facets.whose} />
        </>
      ) : null}
    </div>
  );
}
