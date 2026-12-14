import { BrandLogo } from "@/components/brand-logo";
import { cn } from "@/lib/utils";

/*
 * The board's card sources as their real marks from the shared logo set (brand-logo.tsx; UI v2: no letter tiles): Aftermath's own sun over
 * the horizon (the shared `AftermathMark`, in the text colour), Jira's and Linear's logos in their
 * brand colours. Each sits on a small `surface-2` tile (docs/design/ui-v2/Sidebar.dc.html, the
 * Board button), so the three read as one set in every theme. Pictures only: the control that
 * holds one names the source.
 */

export type BoardSource = "aftermath" | "jira" | "linear";

/** The source's name, for the text and labels beside a logo. */
export const BOARD_SOURCE_NAME: Readonly<Record<BoardSource, string>> = {
  aftermath: "Aftermath",
  jira: "Jira",
  linear: "Linear",
};

/** One source's logo on its 20 px tile; `className` adds to the tile. */
export function SourceLogo({ source, className }: { readonly source: BoardSource; readonly className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-source-logo={source}
      className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-surface-2 text-text", className)}
    >
      <BrandLogo id={source} size={source === "aftermath" ? "sm" : "xs"} />
    </span>
  );
}

/**
 * One source's mark without its tile, 14 px (a board card's footer, `BoardCard.dc.html`):
 * Aftermath's in the text colour around it, Jira's and Linear's in their brand colours.
 */
export function SourceGlyph({ source, className }: { readonly source: BoardSource; readonly className?: string }) {
  return (
    <span aria-hidden="true" data-source-logo={source} className={cn("inline-flex w-3.5 shrink-0 items-center justify-center", className)}>
      <BrandLogo id={source} size="sm" />
    </span>
  );
}

/** The fan per position: left leans left, the middle stands on top, right leans right. */
const FAN = ["relative z-1 -rotate-12", "relative z-3", "relative z-2 rotate-12"] as const;

/**
 * The three sources fanned like a hand of cards (the Board button): each tile overlaps the one
 * before it, ringed in the panel colour with a small shadow so the edges stay crisp in every theme.
 */
export function SourceFan({
  sources = ["aftermath", "jira", "linear"],
  className,
}: {
  readonly sources?: ReadonlyArray<BoardSource>;
  readonly className?: string;
}) {
  return (
    <span aria-hidden="true" data-testid="source-fan" className={cn("inline-flex shrink-0 items-center pr-1 pl-0.5", className)}>
      {sources.slice(0, FAN.length).map((source, i) => (
        <SourceLogo key={source} source={source} className={cn("shadow-sm ring-2 ring-sidebar", i > 0 && "-ml-1.5", FAN[i])} />
      ))}
    </span>
  );
}
