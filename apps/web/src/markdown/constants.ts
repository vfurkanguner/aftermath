/*
 * Rich markdown (phase 10): limits for math and diagrams, the alert kinds and mermaid's theme.
 * Values are fixed by the phase-10 plan's Global Constraints.
 */

/** KaTeX `maxExpand`: macro expansions per formula before KaTeX gives up. */
export const KATEX_MAX_EXPAND = 500;
/** KaTeX `maxSize`: the largest user-specified size, in em. */
export const KATEX_MAX_SIZE_EM = 20;
/** A math source longer than this is shown as code, never handed to KaTeX. */
export const MATH_SOURCE_MAX_CHARS = 4_000;
/** A mermaid source longer than this is `too-large`: shown as code, never rendered. */
export const MERMAID_SOURCE_MAX_CHARS = 20_000;
/** Rendered diagram SVGs kept, keyed by source hash (least recently used dropped first). */
export const MERMAID_SVG_CACHE_MAX = 64;
/** A queued diagram renders at idle, or after this long at the latest. */
export const MERMAID_IDLE_TIMEOUT_MS = 500;

/** GitHub alert kinds (`> [!NOTE]` …); anything else stays a plain blockquote. */
export const ALERT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Mermaid `base` theme variables from §7.8's tokens. */
export const MERMAID_THEME_VARIABLES = {
  background: "#1a1a1a",
  primaryColor: "#232323",
  primaryTextColor: "#ececec",
  primaryBorderColor: "#2a2a2a",
  lineColor: "#9b9b9b",
  secondaryColor: "#1a1a1a",
  tertiaryColor: "#121212",
  // Nodes are a surface step plus a hairline: no drop shadow (mermaid 12 draws one by default).
  dropShadow: "none",
} as const;

/**
 * Streamdown's per-word fade while a turn streams. Off until T10 proves phase 4b's
 * `perf-four-streams` still passes with it on (R7); only T10 flips it.
 */
export const STREAM_FADE_ENABLED = false;
