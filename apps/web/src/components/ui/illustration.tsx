import * as React from "react";
import { cn } from "@/lib/utils";
import type { Hue } from "./hue";

/*
 * Aftermath's own illustrations (UI 8): drawn here, for this app, in one style. A soft disc of
 * the hue's tint behind, objects on the theme's paper (`--illo-paper`/`--illo-shade`) outlined in
 * `--illo-line`, and the hue's ink for what matters. Every colour is a theme token, so each
 * drawing recolours with the theme. No third-party or traced artwork.
 */

/** The drawing's two palette steps and the line/paper tokens, as `var(--…)` strings. */
type Ink = { readonly fg: string; readonly bg: string };
const LINE = "var(--illo-line)";
const PAPER = "var(--illo-paper)";
const SHADE = "var(--illo-shade)";
const ink = (hue: Hue): Ink => ({ fg: `var(--hue-${hue}-fg)`, bg: `var(--hue-${hue}-bg)` });

/** Shared stroke for outlines: one weight across the set. */
const STROKE = { strokeWidth: 2.5, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** The theme's text at `pct` % over nothing: UI v3's neutral washes and hairlines. */
const tone = (pct: number) => `color-mix(in srgb, var(--text) ${pct}%, transparent)`;

const Backdrop = ({ i }: { readonly i: Ink }) => <circle cx="80" cy="62" r="50" fill={i.bg} />;

/** A four-point sparkle centred on (x, y). */
const Sparkle = ({ x, y, r = 5, fill }: { readonly x: number; readonly y: number; readonly r?: number; readonly fill: string }) => (
  <path d={`M${x} ${y - r} Q${x} ${y} ${x + r} ${y} Q${x} ${y} ${x} ${y + r} Q${x} ${y} ${x - r} ${y} Q${x} ${y} ${x} ${y - r}Z`} fill={fill} />
);

/** A cloud whose base runs from x to x+66 at y. */
const cloudPath = (x: number, y: number) =>
  `M${x + 10} ${y} a12 12 0 0 1 -1 -24 a17 17 0 0 1 31 -9 a20 20 0 0 1 35 11 a11 11 0 0 1 1 22 Z`;

/** `neutral`: UI v3's flat drawings, in the theme's text and surfaces only (no hue). */
type Drawing = { readonly hue: Hue; readonly title: string; readonly neutral?: boolean; readonly draw: (i: Ink) => React.ReactNode };

const DRAWINGS = {
  /** First run: a sun rising over the horizon, its reflection below (the Aftermath mark's idea). */
  welcome: {
    hue: "amber",
    title: "Welcome",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <path d="M54 72 A26 26 0 0 1 106 72 Z" fill={PAPER} stroke={i.fg} {...STROKE} />
        <path d="M66 72 A14 14 0 0 1 94 72 Z" fill={i.fg} />
        {[
          [80, 32, 80, 24],
          [56, 42, 51, 37],
          [104, 42, 109, 37],
          [46, 60, 39, 58],
          [114, 60, 121, 58],
        ].map(([x1, y1, x2, y2]) => (
          <line key={`${x1}-${y1}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke={i.fg} {...STROKE} />
        ))}
        <line x1="32" y1="72" x2="128" y2="72" stroke={LINE} {...STROKE} />
        <line x1="62" y1="82" x2="98" y2="82" stroke={i.fg} {...STROKE} />
        <line x1="72" y1="91" x2="88" y2="91" stroke={i.fg} {...STROKE} />
        <Sparkle x={36} y={34} fill={i.fg} />
        <Sparkle x={126} y={28} r={4} fill={LINE} />
      </>
    ),
  },
  /** Sign-in and accounts: an ID card with a portrait, and a lock. */
  signIn: {
    hue: "blue",
    title: "Sign in",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <rect x="36" y="32" width="84" height="58" rx="8" fill={PAPER} stroke={LINE} {...STROKE} />
        <circle cx="60" cy="58" r="13" fill={i.bg} stroke={i.fg} {...STROKE} />
        <circle cx="60" cy="54" r="4.5" fill={i.fg} />
        <path d="M51.5 66 a8.5 7 0 0 1 17 0" fill={i.fg} />
        <line x1="82" y1="52" x2="108" y2="52" stroke={LINE} {...STROKE} />
        <line x1="82" y1="62" x2="100" y2="62" stroke={LINE} {...STROKE} />
        <circle cx="118" cy="88" r="13" fill={i.fg} />
        <rect x="112" y="86" width="12" height="9" rx="2" fill={PAPER} />
        <path d="M114.5 86 v-3 a3.5 3.5 0 0 1 7 0 v3" fill="none" stroke={PAPER} strokeWidth="2" />
      </>
    ),
  },
  /** Pairing a phone: a phone showing a code, and the signal reaching it. */
  phonePairing: {
    hue: "teal",
    title: "Pair a phone",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <rect x="58" y="18" width="44" height="84" rx="9" fill={PAPER} stroke={LINE} {...STROKE} />
        <line x1="74" y1="26" x2="86" y2="26" stroke={LINE} {...STROKE} />
        <rect x="66" y="38" width="11" height="11" rx="2" fill={i.fg} />
        <rect x="83" y="38" width="11" height="11" rx="2" fill={i.fg} />
        <rect x="66" y="55" width="11" height="11" rx="2" fill={i.fg} />
        <rect x="84" y="56" width="4" height="4" rx="1" fill={LINE} />
        <rect x="90" y="62" width="4" height="4" rx="1" fill={LINE} />
        <rect x="84" y="68" width="4" height="4" rx="1" fill={i.fg} />
        <line x1="72" y1="88" x2="88" y2="88" stroke={SHADE} {...STROKE} />
        <path d="M112 50 a14 14 0 0 1 0 20" fill="none" stroke={i.fg} {...STROKE} />
        <path d="M120 43 a24 24 0 0 1 0 34" fill="none" stroke={i.fg} {...STROKE} />
        <path d="M48 50 a14 14 0 0 0 0 20" fill="none" stroke={LINE} {...STROKE} />
      </>
    ),
  },
  /** Machines and the cloud: a cloud above two hosts, wired to both. */
  machines: {
    hue: "violet",
    title: "Machines",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <path d={cloudPath(47, 58)} fill={i.bg} stroke={i.fg} {...STROKE} />
        <line x1="66" y1="60" x2="66" y2="76" stroke={LINE} strokeDasharray="3 4" {...STROKE} />
        <line x1="96" y1="60" x2="96" y2="76" stroke={LINE} strokeDasharray="3 4" {...STROKE} />
        <rect x="48" y="78" width="36" height="22" rx="4" fill={PAPER} stroke={LINE} {...STROKE} />
        <rect x="78" y="78" width="36" height="22" rx="4" fill={PAPER} stroke={LINE} {...STROKE} />
        <circle cx="56" cy="89" r="2.5" fill={i.fg} />
        <circle cx="86" cy="89" r="2.5" fill={i.fg} />
        <line x1="64" y1="89" x2="76" y2="89" stroke={SHADE} {...STROKE} />
        <line x1="94" y1="89" x2="106" y2="89" stroke={SHADE} {...STROKE} />
      </>
    ),
  },
  /** An empty board: three columns, one waiting for its first card. */
  emptyBoard: {
    hue: "orange",
    title: "Empty board",
    neutral: true,
    // UI v3 (BoardSlack.dc.html): neutral, not in its hue. A soft ring, two faint cards turned
    // apart, a raised tile with the board's duotone kanban glyph, and three specks.
    draw: () => (
      <>
        <circle cx="80" cy="60" r="51" fill={tone(3)} />
        <circle cx="80" cy="60" r="37" fill={tone(4)} />
        <rect x="49.6" y="36" width="48" height="48" rx="12.8" transform="rotate(-10 73.6 60)" fill="var(--surface)" stroke={tone(10)} />
        <rect x="62.4" y="36" width="48" height="48" rx="12.8" transform="rotate(8 86.4 60)" fill="var(--surface)" stroke={tone(10)} />
        <rect x="54.4" y="32.8" width="51.2" height="51.2" rx="14.4" fill="var(--surface-2)" stroke={tone(16)} />
        <svg x="65.6" y="44" width="28.8" height="28.8" viewBox="0 0 256 256">
          <path d="M216,56v64H160V56ZM40,208a8,8,0,0,0,8,8H88a8,8,0,0,0,8-8V120H40Z" fill="var(--text)" opacity=".18" />
          <path
            d="M216,48H40a8,8,0,0,0-8,8V208a16,16,0,0,0,16,16H88a16,16,0,0,0,16-16V160h48v16a16,16,0,0,0,16,16h40a16,16,0,0,0,16-16V56A8,8,0,0,0,216,48Zm-8,64H168V64h40ZM88,64v48H48V64Zm0,144H48V128H88Zm16-64V64h48v80Zm64,32V128h40v48Z"
            fill="var(--text)"
          />
        </svg>
        <circle cx="120" cy="27.2" r="2" fill={tone(25)} />
        <circle cx="36.8" cy="76.8" r="1.6" fill={tone(20)} />
        <circle cx="128" cy="83.2" r="1.2" fill={tone(20)} />
      </>
    ),
  },
  /** No chats yet: a message, and the reply still to come. */
  emptyChats: {
    hue: "pink",
    title: "No threads",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <path d="M44 30 h48 a10 10 0 0 1 10 10 v18 a10 10 0 0 1 -10 10 h-36 l-10 9 v-9 h-2 a10 10 0 0 1 -10 -10 v-18 a10 10 0 0 1 10 -10 Z" fill={PAPER} stroke={LINE} {...STROKE} />
        <line x1="46" y1="44" x2="88" y2="44" stroke={LINE} {...STROKE} />
        <line x1="46" y1="54" x2="74" y2="54" stroke={LINE} {...STROKE} />
        <path d="M78 62 h40 a10 10 0 0 1 10 10 v12 a10 10 0 0 1 -10 10 h-2 v8 l-9 -8 h-29 a10 10 0 0 1 -10 -10 v-12 a10 10 0 0 1 10 -10 Z" fill={i.bg} stroke={i.fg} strokeDasharray="5 4" {...STROKE} />
        <circle cx="88" cy="78" r="3" fill={i.fg} />
        <circle cx="98" cy="78" r="3" fill={i.fg} />
        <circle cx="108" cy="78" r="3" fill={i.fg} />
      </>
    ),
  },
  /** No results: a magnifier over nothing. */
  noResults: {
    hue: "blue",
    title: "No results",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <line x1="90" y1="72" x2="110" y2="92" stroke={LINE} strokeWidth="8" strokeLinecap="round" />
        <circle cx="72" cy="54" r="26" fill={PAPER} stroke={LINE} strokeWidth="3" />
        <circle cx="72" cy="54" r="18" fill={i.bg} />
        <line x1="64" y1="54" x2="80" y2="54" stroke={i.fg} {...STROKE} />
        <Sparkle x={118} y={36} r={4} fill={i.fg} />
        <Sparkle x={40} y={84} r={3.5} fill={LINE} />
      </>
    ),
  },
  /** No changes (a clean git tree): the history, and a check that nothing is pending. */
  noChanges: {
    hue: "green",
    title: "No changes",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <line x1="56" y1="22" x2="56" y2="102" stroke={LINE} {...STROKE} />
        <path d="M56 70 C56 54 76 56 76 40 V30" fill="none" stroke={LINE} {...STROKE} />
        <circle cx="56" cy="34" r="6" fill={PAPER} stroke={LINE} {...STROKE} />
        <circle cx="56" cy="70" r="6" fill={PAPER} stroke={LINE} {...STROKE} />
        <circle cx="76" cy="30" r="6" fill={PAPER} stroke={LINE} {...STROKE} />
        <circle cx="98" cy="74" r="20" fill={i.bg} stroke={i.fg} {...STROKE} />
        <path d="M89 74 l6 6 l12 -12" fill="none" stroke={i.fg} strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
  },
  /** Something failed or the connection is gone: a cloud, cut. */
  error: {
    hue: "red",
    title: "Offline",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <path d={cloudPath(47, 76)} fill={PAPER} stroke={LINE} {...STROKE} />
        <line x1="54" y1="30" x2="108" y2="90" stroke={i.fg} strokeWidth="3.5" strokeLinecap="round" />
        <circle cx="118" cy="88" r="12" fill={i.fg} />
        <line x1="118" y1="82" x2="118" y2="89" stroke={PAPER} strokeWidth="3" strokeLinecap="round" />
        <circle cx="118" cy="94.5" r="1.8" fill={PAPER} />
      </>
    ),
  },
  /** All done: a list with every item ticked, and a little celebration. */
  allDone: {
    hue: "green",
    title: "All done",
    draw: (i) => (
      <>
        <Backdrop i={i} />
        <rect x="52" y="20" width="56" height="82" rx="7" fill={PAPER} stroke={LINE} {...STROKE} />
        {[34, 54, 74].map((y) => (
          <React.Fragment key={y}>
            <rect x="60" y={y} width="12" height="12" rx="3" fill={i.bg} stroke={i.fg} strokeWidth="2" />
            <path d={`M62.5 ${y + 6} l2.5 2.5 l5 -5`} fill="none" stroke={i.fg} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            <line x1="78" y1={y + 6} x2="100" y2={y + 6} stroke={LINE} {...STROKE} />
          </React.Fragment>
        ))}
        <Sparkle x={38} y={32} fill="var(--hue-amber-fg)" />
        <Sparkle x={124} y={42} r={4} fill="var(--hue-pink-fg)" />
        <Sparkle x={36} y={86} r={4} fill="var(--hue-blue-fg)" />
        <Sparkle x={122} y={92} fill="var(--hue-violet-fg)" />
      </>
    ),
  },
} as const satisfies Record<string, Drawing>;

export type IllustrationName = keyof typeof DRAWINGS;
export const ILLUSTRATION_NAMES = Object.keys(DRAWINGS) as IllustrationName[];
/** What each drawing shows, in words (the gallery's captions; a `label` when it carries meaning). */
export const illustrationTitle = (name: IllustrationName): string => DRAWINGS[name].title;
/** Whether a drawing is UI v3's neutral kind (the theme's text and surfaces, no hue). */
export const illustrationNeutral = (name: IllustrationName): boolean => (DRAWINGS[name] as Drawing).neutral === true;
/** The hue each drawing is drawn in by default. */
export const illustrationHue = (name: IllustrationName): Hue => DRAWINGS[name].hue;

/** Widths from the spacing scale, 4:3: 96×72, 128×96, 160×120 px. */
const SIZE = { sm: "w-24 h-18", md: "w-32 h-24", lg: "w-40 h-30" } as const;
export type IllustrationSize = keyof typeof SIZE;

/**
 * One of Aftermath's illustrations, for onboarding, sign-in and empty or finished states. Each
 * has its own hue (`hue` overrides it). Decorative (hidden from assistive tech) unless `label` is
 * given: then it is an image with that name. Never the only place a message is said.
 */
function Illustration({
  name,
  size = "md",
  hue,
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"svg">, "children" | "name"> & {
  readonly name: IllustrationName;
  readonly size?: IllustrationSize;
  readonly hue?: Hue;
  readonly label?: string;
}) {
  const drawing: Drawing = DRAWINGS[name];
  return (
    <svg
      data-slot="illustration"
      data-illustration={name}
      data-size={size}
      viewBox="0 0 160 120"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      focusable="false"
      className={cn("shrink-0", SIZE[size], className)}
      {...props}
    >
      {drawing.draw(ink(hue ?? drawing.hue))}
    </svg>
  );
}

export { Illustration };
