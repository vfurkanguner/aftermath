import { createHash } from "node:crypto";
import { DESIGN_MAX_SCREENS, DESIGN_NAME_MAX, DESIGN_SIZE, DesignScreen } from "@aftermath/contracts";
import { Schema } from "effect";

/*
 * A design's files: `canvas.json` (its screens, their places and sizes) and one HTML file per drawn
 * screen, `<screen id>.html`. Pure: a change gives the new canvas and the files it writes or drops;
 * `service.ts` stores them.
 */

const Canvas = Schema.Struct({ screens: Schema.Array(DesignScreen) });
export type Canvas = typeof Canvas.Type;
export const EMPTY_CANVAS: Canvas = { screens: [] };
/** Between two screens side by side. */
const GAP = 80;
const PLACE_MAX = 100_000;

export type DesignChange =
  /** Empty screens, named, side by side: what is about to be drawn. */
  | { readonly do: "plan"; readonly names: ReadonlyArray<string>; readonly width?: number; readonly height?: number }
  /** Draws a screen, or changes its name, size or place; one with a new name is added. */
  | {
      readonly do: "screen";
      readonly screen: string;
      readonly html?: string;
      readonly name?: string;
      readonly width?: number;
      readonly height?: number;
      readonly x?: number;
      readonly y?: number;
    }
  | { readonly do: "edit"; readonly screen: string; readonly oldText: string; readonly newText: string }
  | { readonly do: "remove"; readonly screen: string };

/** A refusal the agent reads. */
export class DesignRefused extends Error {}

export const DESIGN_COPY = {
  noScreens: "Name at least one screen, one per line.",
  tooMany: `Too many screens: at most ${DESIGN_MAX_SCREENS} in one design.`,
  size: `width and height are whole numbers from ${DESIGN_SIZE.min} to ${DESIGN_SIZE.max}.`,
  place: "x and y are whole numbers, in CSS pixels.",
  noScreen: (screen: string, canvas: Canvas) => `There is no screen "${screen}". The screens: ${canvas.screens.map((s) => s.name).join(", ") || "none"}.`,
  notDrawn: (screen: string) => `"${screen}" is not drawn yet. Draw it with design_screen.`,
  noMatch: "old_text is not in that screen. Read the screen with artifact_read and copy the text exactly.",
  manyMatches: (n: number) => `old_text is in that screen ${n} times. Pass more of the text around it, so it is there once.`,
  same: "old_text and new_text are the same.",
} as const;

export const screenFile = (id: string): string => `${id}.html`;
export const canvasText = (canvas: Canvas): string => `${JSON.stringify(canvas, null, 2)}\n`;
/** The canvas in a version's files; one that cannot be read has no screens. */
export const parseCanvas = (text: string): Canvas => {
  try {
    return Schema.decodeUnknownSync(Canvas)(JSON.parse(text));
  } catch {
    return EMPTY_CANVAS;
  }
};

const revOf = (html: string): string => createHash("sha256").update(html).digest("hex").slice(0, 12);
const nameOf = (text: string): string => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, DESIGN_NAME_MAX).join("");
const sizeOf = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < DESIGN_SIZE.min || value > DESIGN_SIZE.max) throw new DesignRefused(DESIGN_COPY.size);
  return value;
};

const placeOf = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Math.abs(value) > PLACE_MAX) throw new DesignRefused(DESIGN_COPY.place);
  return value;
};

/** A file-safe id from the name, not taken yet. */
const idFor = (name: string, canvas: Canvas): string => {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/ı/g, "i")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "screen";
  let id = base;
  for (let n = 2; canvas.screens.some((s) => s.id === id); n++) id = `${base}-${n}`;
  return id;
};

const add = (canvas: Canvas, name: string, size: { readonly width?: number | undefined; readonly height?: number | undefined }): Canvas => {
  if (canvas.screens.length >= DESIGN_MAX_SCREENS) throw new DesignRefused(DESIGN_COPY.tooMany);
  // Beside the last one, in its row, at its size: a flow reads from left to right.
  const last = canvas.screens.at(-1);
  const screen: DesignScreen = {
    id: idFor(name, canvas),
    name,
    x: last === undefined ? 0 : Math.max(...canvas.screens.filter((s) => s.y === last.y).map((s) => s.x + s.width)) + GAP,
    y: last?.y ?? 0,
    width: sizeOf(size.width, last?.width ?? DESIGN_SIZE.width),
    height: sizeOf(size.height, last?.height ?? DESIGN_SIZE.height),
    rev: null,
  };
  return { screens: [...canvas.screens, screen] };
};

const find = (canvas: Canvas, wanted: string): DesignScreen | undefined => {
  const name = nameOf(wanted);
  return canvas.screens.find((s) => s.id === name) ?? canvas.screens.find((s) => s.name.toLowerCase() === name.toLowerCase());
};

export interface DesignResult {
  readonly canvas: Canvas;
  /** What the change writes, by file name; null drops the file. */
  readonly files: ReadonlyMap<string, string | null>;
}

/** Applies one change. `read`: a drawn screen's HTML. Throws `DesignRefused`. */
export const applyDesignChange = (canvas: Canvas, change: DesignChange, read: (file: string) => string): DesignResult => {
  if (change.do === "plan") {
    const names = change.names.map(nameOf).filter((n) => n !== "");
    if (names.length === 0) throw new DesignRefused(DESIGN_COPY.noScreens);
    return { canvas: names.reduce((c, name) => add(c, name, change), canvas), files: new Map() };
  }
  const known = find(canvas, change.screen);
  if (change.do === "screen") {
    const wanted = nameOf(change.screen);
    if (known === undefined && (wanted === "" || change.html === undefined)) throw new DesignRefused(DESIGN_COPY.noScreen(wanted, canvas));
    const base = known === undefined ? add(canvas, wanted, change) : canvas;
    const at = known ?? base.screens.at(-1)!;
    const next: DesignScreen = {
      ...at,
      name: nameOf(change.name ?? "") || at.name,
      width: sizeOf(change.width, at.width),
      height: sizeOf(change.height, at.height),
      x: placeOf(change.x, at.x),
      y: placeOf(change.y, at.y),
      rev: change.html === undefined ? at.rev : revOf(change.html),
    };
    return {
      canvas: { screens: base.screens.map((s) => (s.id === at.id ? next : s)) },
      files: change.html === undefined ? new Map() : new Map([[screenFile(at.id), change.html]]),
    };
  }
  if (known === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(change.screen, canvas));
  if (change.do === "remove") {
    return { canvas: { screens: canvas.screens.filter((s) => s.id !== known.id) }, files: new Map([[screenFile(known.id), null]]) };
  }
  if (known.rev === null) throw new DesignRefused(DESIGN_COPY.notDrawn(known.name));
  if (change.oldText === change.newText) throw new DesignRefused(DESIGN_COPY.same);
  const parts = read(screenFile(known.id)).split(change.oldText);
  if (change.oldText === "" || parts.length === 1) throw new DesignRefused(DESIGN_COPY.noMatch);
  if (parts.length > 2) throw new DesignRefused(DESIGN_COPY.manyMatches(parts.length - 1));
  const html = parts.join(change.newText);
  return {
    canvas: { screens: canvas.screens.map((s) => (s.id === known.id ? { ...s, rev: revOf(html) } : s)) },
    files: new Map([[screenFile(known.id), html]]),
  };
};
