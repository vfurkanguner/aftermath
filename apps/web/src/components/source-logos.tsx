import { cn } from "@/lib/utils";

/*
 * The board's card sources as their real marks (UI v2: no letter tiles): Aftermath's own sun over
 * the horizon (the app icon, apps/desktop/build/icon.svg), Jira's and Linear's logos. Each sits on
 * a small rounded tile so the three read as one set wherever they stand together (the sidebar's
 * Board button fans them). Pictures only: the control that holds one names the source.
 */

export type BoardSource = "aftermath" | "jira" | "linear";

/** The source's name, for the text and labels beside a logo. */
export const BOARD_SOURCE_NAME: Readonly<Record<BoardSource, string>> = {
  aftermath: "Aftermath",
  jira: "Jira",
  linear: "Linear",
};

const TILE = "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-sm";

function AftermathGlyph() {
  return (
    <svg viewBox="252 380 520 360" className="size-[78%]" fill="none" stroke="currentColor" strokeLinecap="round">
      <path d="M352 560 A160 160 0 0 1 672 560" strokeWidth="44" />
      <path d="M276 560 H748" strokeWidth="44" />
      <path d="M372 640 H652" strokeWidth="36" strokeOpacity="0.6" />
      <path d="M444 708 H580" strokeWidth="32" strokeOpacity="0.3" />
      <path d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function JiraGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="size-[70%]" fill="currentColor">
      <path d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z" />
    </svg>
  );
}

function LinearGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="size-[70%]" fill="currentColor">
      <path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z" />
    </svg>
  );
}

/** One source's logo on its tile; `className` sets the size (20 px by default). */
export function SourceLogo({ source, className }: { readonly source: BoardSource; readonly className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-source-logo={source}
      className={cn(
        TILE,
        "size-5",
        source === "aftermath" && "bg-brand-aftermath-bg text-brand-aftermath",
        source === "jira" && "bg-brand-jira-bg text-brand-jira",
        source === "linear" && "bg-brand-linear-bg text-brand-linear",
        className,
      )}
    >
      {source === "aftermath" ? <AftermathGlyph /> : source === "jira" ? <JiraGlyph /> : <LinearGlyph />}
    </span>
  );
}

/** The fan's tilt per position: left leans left, the middle stands, right leans right. */
const FAN = ["-rotate-[10deg] translate-y-px", "z-10", "rotate-[10deg] translate-y-px"] as const;

/**
 * The three sources fanned like a hand of cards (the Board button): each tile overlaps the one
 * before it, ringed in the surface colour so the edges stay crisp in every theme.
 */
export function SourceFan({
  sources = ["aftermath", "jira", "linear"],
  className,
}: {
  readonly sources?: ReadonlyArray<BoardSource>;
  readonly className?: string;
}) {
  return (
    <span aria-hidden="true" data-testid="source-fan" className={cn("inline-flex shrink-0 items-center", className)}>
      {sources.slice(0, FAN.length).map((source, i) => (
        <SourceLogo
          key={source}
          source={source}
          className={cn("size-4.5 ring-2 ring-sidebar", i > 0 && "-ml-1.5", FAN[i])}
        />
      ))}
    </span>
  );
}
