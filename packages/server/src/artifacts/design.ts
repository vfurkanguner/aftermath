import { createHash } from "node:crypto";
import {
  DESIGN_MAX_PAGES,
  DESIGN_MAX_SCREENS,
  DESIGN_MAX_TWEAKS,
  DESIGN_NAME_MAX,
  DESIGN_SIZE,
  DESIGN_TWEAK_KINDS,
  type DesignEdit,
  DesignPage,
  DesignScreen,
  DesignTweak,
  FIRST_PAGE,
  linksIn,
  pageOf,
  pagesOf,
  TWEAK_ID,
  TWEAK_OPTION,
  TWEAK_UNIT,
  tweakValue,
} from "@aftermath/contracts";
import { Schema } from "effect";

/*
 * A design's files: `canvas.json` (its pages, tweaks and screens, their places and sizes) and one
 * HTML file per drawn screen, `<screen id>.html`. Pure: a change gives the new canvas and the files
 * it writes or drops; `service.ts` stores them.
 */

const Canvas = Schema.Struct({ pages: Schema.Array(DesignPage), tweaks: Schema.Array(DesignTweak), screens: Schema.Array(DesignScreen) });
export type Canvas = typeof Canvas.Type;
/** As stored: a design made before pages and tweaks has neither. */
const StoredCanvas = Schema.Struct({ pages: Schema.optionalKey(Schema.Array(DesignPage)), tweaks: Schema.optionalKey(Schema.Array(DesignTweak)), screens: Schema.Array(DesignScreen) });
export const EMPTY_CANVAS: Canvas = { pages: [], tweaks: [], screens: [] };
/** Between two screens side by side, and between two rows. */
const GAP = 80;
const ROW_GAP = 120;
/** Screens in a row once they are arranged. */
const ROW_WIDTH = 4000;
const PLACE_MAX = 100_000;

export type DesignChange =
  | DesignEdit
  /** Empty screens, named, side by side: what is about to be drawn. `page`: on this page, made when it is not there. */
  | { readonly do: "plan"; readonly names: ReadonlyArray<string>; readonly page?: string; readonly width?: number; readonly height?: number }
  /** Draws a screen, or changes its name, size, place or page; one with a new name is added. */
  | {
      readonly do: "screen";
      readonly screen: string;
      readonly html?: string;
      readonly name?: string;
      readonly width?: number;
      readonly height?: number;
      readonly x?: number;
      readonly y?: number;
      readonly page?: string;
      readonly hidden?: boolean;
    }
  | { readonly do: "edit"; readonly screen: string; readonly oldText: string; readonly newText: string }
  /** A tweak as an agent declares it: a new one, or another shape for one there is. */
  | {
      readonly do: "tweak";
      readonly tweak: string;
      readonly label?: string;
      readonly kind?: string;
      readonly value?: string;
      readonly options?: ReadonlyArray<string>;
      readonly min?: number;
      readonly max?: number;
      readonly step?: number;
      readonly unit?: string;
    }
  | { readonly do: "remove-tweak"; readonly tweak: string };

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
  noPage: (page: string, canvas: Canvas) => `There is no page "${page}". The pages: ${pagesOf(canvas).map((p) => p.name).join(", ")}.`,
  pageName: "A page needs a name.",
  tooManyPages: `Too many pages: at most ${DESIGN_MAX_PAGES} in one design.`,
  lastPage: "A design keeps at least one page.",
  noTweak: (id: string, canvas: Canvas) => `There is no tweak "${id}". The tweaks: ${canvas.tweaks.map((t) => t.id).join(", ") || "none"}.`,
  tweakId: "A tweak's id is its CSS name: lower case letters, digits and -, starting with a letter, at most 31 characters.",
  tweakKind: `A tweak's kind is one of ${DESIGN_TWEAK_KINDS.join(", ")}.`,
  tweakOptions: "A choice needs options, one per line: letters, digits, spaces and . _ -, at most 12.",
  tweakUnit: "unit is px, rem, em, %, deg, ms, s, vh or vw.",
  tweakValue: (t: Pick<DesignTweak, "id" | "kind" | "options">) =>
    `That is not a value of ${t.id}: ${{ color: "a colour is #rrggbb", number: "it is a number", toggle: "it is on or off", choice: `it is one of ${(t.options ?? []).join(", ")}` }[t.kind]}.`,
  tooManyTweaks: `Too many tweaks: at most ${DESIGN_MAX_TWEAKS}. Keep the few that change the whole design.`,
} as const;

export const screenFile = (id: string): string => `${id}.html`;
/** Pages and tweaks are written once there are any. */
export const canvasText = ({ pages, tweaks, screens }: Canvas): string =>
  `${JSON.stringify({ ...(pages.length === 0 ? {} : { pages }), ...(tweaks.length === 0 ? {} : { tweaks }), screens }, null, 2)}\n`;
/** The canvas in a version's files; one that cannot be read has no screens. */
export const parseCanvas = (text: string): Canvas => {
  try {
    return { ...EMPTY_CANVAS, ...Schema.decodeUnknownSync(StoredCanvas)(JSON.parse(text)) };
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
const idFor = (name: string, taken: ReadonlyArray<{ readonly id: string }>, fallback: string): string => {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/ı/g, "i")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || fallback;
  let id = base;
  for (let n = 2; taken.some((s) => s.id === id); n++) id = `${base}-${n}`;
  return id;
};

const byName = <T extends { readonly id: string; readonly name: string }>(all: ReadonlyArray<T>, wanted: string): T | undefined => {
  const name = nameOf(wanted);
  return all.find((s) => s.id === name) ?? all.find((s) => s.name.toLowerCase() === name.toLowerCase());
};
const find = (canvas: Canvas, wanted: string): DesignScreen | undefined => byName(canvas.screens, wanted);
const pageNamed = (canvas: Canvas, wanted: string): DesignPage => {
  const page = byName(pagesOf(canvas), wanted);
  if (page === undefined) throw new DesignRefused(DESIGN_COPY.noPage(nameOf(wanted), canvas));
  return page;
};
const onPage = (canvas: Canvas, page: string): DesignScreen[] => canvas.screens.filter((s) => pageOf(canvas, s) === page);
/** What a screen on `page` carries: nothing for the only page there is. */
const pageKey = (canvas: Canvas, page: string): { readonly page?: string } => (canvas.pages.length === 0 ? {} : { page });

/** The canvas with a page of this name, and that page. */
const withPage = (canvas: Canvas, name: string): { readonly canvas: Canvas; readonly page: DesignPage } => {
  const clean = nameOf(name);
  if (clean === "") throw new DesignRefused(DESIGN_COPY.pageName);
  // What was drawn before there were pages stays, on a first page of its own.
  const before = canvas.pages.length === 0 && canvas.screens.length > 0 ? [FIRST_PAGE] : canvas.pages;
  if (before.length >= DESIGN_MAX_PAGES) throw new DesignRefused(DESIGN_COPY.tooManyPages);
  const page = { id: idFor(clean, before, "page"), name: clean };
  return { canvas: { ...canvas, pages: [...before, page] }, page };
};

const add = (canvas: Canvas, name: string, page: string, size: { readonly width?: number | undefined; readonly height?: number | undefined }): Canvas => {
  if (canvas.screens.length >= DESIGN_MAX_SCREENS) throw new DesignRefused(DESIGN_COPY.tooMany);
  // Beside the last one of its page, in its row, at its size: a flow reads from left to right.
  const there = onPage(canvas, page);
  const last = there.at(-1);
  const like = last ?? canvas.screens.at(-1);
  const screen: DesignScreen = {
    id: idFor(name, canvas.screens, "screen"),
    name,
    x: last === undefined ? 0 : Math.max(...there.filter((s) => s.y === last.y).map((s) => s.x + s.width)) + GAP,
    y: last?.y ?? 0,
    width: sizeOf(size.width, like?.width ?? DESIGN_SIZE.width),
    height: sizeOf(size.height, like?.height ?? DESIGN_SIZE.height),
    rev: null,
    ...pageKey(canvas, page),
  };
  return { ...canvas, screens: [...canvas.screens, screen] };
};

/** A page's screens in rows, in their order: where the canvas was moved about by hand, tidy again. */
const arranged = (canvas: Canvas, page: string): Canvas => {
  const places = new Map<string, { readonly x: number; readonly y: number }>();
  let x = 0;
  let y = 0;
  let tall = 0;
  for (const s of onPage(canvas, page).filter((one) => one.hidden !== true).sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (x > 0 && x + s.width > ROW_WIDTH) {
      x = 0;
      y += tall + ROW_GAP;
      tall = 0;
    }
    places.set(s.id, { x, y });
    x += s.width + GAP;
    tall = Math.max(tall, s.height);
  }
  return { ...canvas, screens: canvas.screens.map((s) => ({ ...s, ...places.get(s.id) })) };
};

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The words' only place between two tags, or null: `[start, end]` in the HTML. */
const wordsIn = (html: string, words: string): readonly [number, number] | null => {
  const parts = escapeHtml(words).trim().split(/\s+/).filter((p) => p !== "").map(escapeRegExp);
  if (parts.length === 0) return null;
  const found = [...html.matchAll(new RegExp(`(>\\s*)(${parts.join("\\s+")})(?=\\s*<)`, "g"))];
  if (found.length !== 1) return null;
  const start = found[0]!.index + found[0]![1]!.length;
  return [start, start + found[0]![2]!.length];
};

const tweakOf = (canvas: Canvas, change: Extract<DesignChange, { do: "tweak" }>): DesignTweak => {
  const id = change.tweak.trim().replace(/^--/, "");
  if (!TWEAK_ID.test(id)) throw new DesignRefused(DESIGN_COPY.tweakId);
  const old = canvas.tweaks.find((t) => t.id === id);
  const kind = DESIGN_TWEAK_KINDS.find((k) => k === (change.kind ?? old?.kind));
  if (kind === undefined) throw new DesignRefused(DESIGN_COPY.tweakKind);
  const same = old?.kind === kind ? old : undefined;
  const options = change.options?.map((o) => o.trim()).filter((o) => o !== "") ?? same?.options;
  if (kind === "choice" && (options === undefined || options.length < 2 || options.length > 12 || !options.every((o) => TWEAK_OPTION.test(o)))) throw new DesignRefused(DESIGN_COPY.tweakOptions);
  const unit = change.unit?.trim() ?? same?.unit;
  if (unit !== undefined && !TWEAK_UNIT.test(unit)) throw new DesignRefused(DESIGN_COPY.tweakUnit);
  const num = (key: "min" | "max" | "step") => change[key] ?? same?.[key];
  const [min, max, step] = [num("min"), num("max"), num("step")];
  if ([min, max, step].some((n) => n !== undefined && !Number.isFinite(n)) || (step !== undefined && step <= 0) || (min !== undefined && max !== undefined && min >= max)) {
    throw new DesignRefused(DESIGN_COPY.tweakValue({ id, kind: "number" }));
  }
  const shape = {
    id,
    label: nameOf(change.label ?? old?.label ?? id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase())),
    kind,
    ...(options === undefined || (kind !== "choice" && kind !== "color") ? {} : { options: kind === "color" ? options.filter((o) => tweakValue({ kind }, o) !== null) : options }),
    ...(kind !== "number" ? {} : { ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }), ...(step === undefined ? {} : { step }), ...(unit === undefined ? {} : { unit }) }),
  };
  const value = tweakValue(shape, change.value ?? same?.value ?? (kind === "toggle" ? "off" : kind === "choice" ? options![0]! : ""));
  if (value === null) throw new DesignRefused(DESIGN_COPY.tweakValue(shape));
  return { ...shape, value, initial: change.value === undefined ? (same?.initial ?? value) : value };
};

export interface DesignResult {
  readonly canvas: Canvas;
  /** What the change writes, by file name; null drops the file. */
  readonly files: ReadonlyMap<string, string | null>;
}

const NONE: ReadonlyMap<string, null> = new Map();
const swap = (canvas: Canvas, next: DesignScreen): Canvas => ({ ...canvas, screens: canvas.screens.map((s) => (s.id === next.id ? next : s)) });

/** Applies one change. `read`: a drawn screen's HTML. Throws `DesignRefused`. */
export const applyDesignChange = (canvas: Canvas, change: DesignChange, read: (file: string) => string): DesignResult => {
  if (change.do === "plan") {
    const names = change.names.map(nameOf).filter((n) => n !== "");
    if (names.length === 0) throw new DesignRefused(DESIGN_COPY.noScreens);
    const known = change.page === undefined ? pagesOf(canvas)[0] : byName(pagesOf(canvas), change.page);
    const at = known === undefined ? withPage(canvas, change.page ?? "") : { canvas, page: known };
    return { canvas: names.reduce((c, name) => add(c, name, at.page.id, change), at.canvas), files: NONE };
  }
  if (change.do === "page") {
    if (change.page === undefined) return { canvas: withPage(canvas, change.name).canvas, files: NONE };
    const page = pageNamed(canvas, change.page);
    const name = nameOf(change.name);
    if (name === "") throw new DesignRefused(DESIGN_COPY.pageName);
    return { canvas: { ...canvas, pages: pagesOf(canvas).map((p) => (p.id === page.id ? { ...p, name } : p)) }, files: NONE };
  }
  if (change.do === "remove-page") {
    const page = pageNamed(canvas, change.page);
    if (canvas.pages.length < 2) throw new DesignRefused(DESIGN_COPY.lastPage);
    const gone = onPage(canvas, page.id);
    const left = canvas.screens.filter((s) => !gone.includes(s)).map((s) => ({ ...s, page: pageOf(canvas, s) }));
    return { canvas: { ...canvas, pages: canvas.pages.filter((p) => p.id !== page.id), screens: left }, files: new Map(gone.map((s) => [screenFile(s.id), null])) };
  }
  if (change.do === "arrange") return { canvas: arranged(canvas, pageNamed(canvas, change.page).id), files: NONE };
  if (change.do === "tweak") {
    const next = tweakOf(canvas, change);
    const known = canvas.tweaks.some((t) => t.id === next.id);
    if (!known && canvas.tweaks.length >= DESIGN_MAX_TWEAKS) throw new DesignRefused(DESIGN_COPY.tooManyTweaks);
    return { canvas: { ...canvas, tweaks: known ? canvas.tweaks.map((t) => (t.id === next.id ? next : t)) : [...canvas.tweaks, next] }, files: NONE };
  }
  if (change.do === "set-tweak" || change.do === "remove-tweak") {
    const id = change.tweak.trim().replace(/^--/, "");
    const tweak = canvas.tweaks.find((t) => t.id === id);
    if (tweak === undefined) throw new DesignRefused(DESIGN_COPY.noTweak(id, canvas));
    if (change.do === "remove-tweak") return { canvas: { ...canvas, tweaks: canvas.tweaks.filter((t) => t !== tweak) }, files: NONE };
    const value = tweakValue(tweak, change.value);
    if (value === null) throw new DesignRefused(DESIGN_COPY.tweakValue(tweak));
    return { canvas: { ...canvas, tweaks: canvas.tweaks.map((t) => (t === tweak ? { ...t, value } : t)) }, files: NONE };
  }
  const known = find(canvas, change.screen);
  if (change.do === "screen") {
    const html = "html" in change ? change.html : undefined;
    const wanted = nameOf(change.screen);
    if (known === undefined && (wanted === "" || html === undefined)) throw new DesignRefused(DESIGN_COPY.noScreen(wanted, canvas));
    const page = change.page === undefined ? undefined : pageNamed(canvas, change.page).id;
    const base = known === undefined ? add(canvas, wanted, page ?? pagesOf(canvas)[0]!.id, change) : canvas;
    const at = known ?? base.screens.at(-1)!;
    // On another page it goes after what is there, unless it is told where.
    const moved = known !== undefined && page !== undefined && page !== pageOf(canvas, known) ? add({ ...canvas, screens: canvas.screens.filter((s) => s !== known) }, known.name, page, known).screens.at(-1)! : at;
    const { hidden: wasHidden, ...rest } = at;
    const hidden = change.hidden ?? wasHidden === true;
    const next: DesignScreen = {
      ...rest,
      name: nameOf(change.name ?? "") || at.name,
      width: sizeOf(change.width, at.width),
      height: sizeOf(change.height, at.height),
      x: placeOf(change.x, moved.x),
      y: placeOf(change.y, moved.y),
      rev: html === undefined ? at.rev : revOf(html),
      ...(page === undefined ? {} : pageKey(canvas, page)),
      ...(hidden ? { hidden } : {}),
    };
    return { canvas: swap(base, next), files: html === undefined ? NONE : new Map([[screenFile(at.id), html]]) };
  }
  if (known === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(change.screen, canvas));
  if (change.do === "remove") {
    return { canvas: { ...canvas, screens: canvas.screens.filter((s) => s.id !== known.id) }, files: new Map([[screenFile(known.id), null]]) };
  }
  if (change.do === "duplicate") {
    const next = add(canvas, nameOf(`${known.name} copy`), pageOf(canvas, known), known);
    const copy = { ...next.screens.at(-1)!, rev: known.rev };
    return { canvas: swap(next, copy), files: known.rev === null ? NONE : new Map([[screenFile(copy.id), read(screenFile(known.id))]]) };
  }
  if (known.rev === null) throw new DesignRefused(DESIGN_COPY.notDrawn(known.name));
  const source = read(screenFile(known.id));
  const written = (html: string): DesignResult => ({ canvas: swap(canvas, { ...known, rev: revOf(html) }), files: new Map([[screenFile(known.id), html]]) });
  if (change.do === "words") {
    const place = wordsIn(source, change.from);
    if (place === null) throw new DesignRefused(DESIGN_COPY.noMatch);
    return written(source.slice(0, place[0]) + escapeHtml(change.to.trim()) + source.slice(place[1]));
  }
  if (change.oldText === change.newText) throw new DesignRefused(DESIGN_COPY.same);
  const parts = source.split(change.oldText);
  if (change.oldText === "" || parts.length === 1) throw new DesignRefused(DESIGN_COPY.noMatch);
  if (parts.length > 2) throw new DesignRefused(DESIGN_COPY.manyMatches(parts.length - 1));
  return written(parts.join(change.newText));
};

/** Links that lead to no screen, as `Cart → payments`. */
export const brokenLinks = (canvas: Canvas, read: (file: string) => string): string[] =>
  canvas.screens
    .filter((s) => s.rev !== null)
    .flatMap((s) => linksIn(read(screenFile(s.id))).filter((to) => !canvas.screens.some((one) => one.id === to)).map((to) => `${s.name} → ${to}`));

/** What a share shows on its one canvas: the drawn screens, one page under the other. */
export const shareLayout = (canvas: Canvas): DesignScreen[] => {
  let top = 0;
  return pagesOf(canvas).flatMap((p) => {
    const shown = onPage(canvas, p.id).filter((s) => s.rev !== null && s.hidden !== true);
    if (shown.length === 0) return [];
    const from = Math.min(...shown.map((s) => s.y));
    const placed = shown.map((s) => ({ ...s, y: Math.round(s.y - from + top) }));
    top = Math.max(...placed.map((s) => s.y + s.height)) + 2 * ROW_GAP;
    return placed;
  });
};
