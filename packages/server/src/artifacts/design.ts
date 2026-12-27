import { createHash } from "node:crypto";
import {
  cleanSelector,
  DESIGN_GRID_LIMITS,
  DESIGN_MAX_GUIDES,
  DESIGN_MAX_PAGES,
  DESIGN_MAX_SCREENS,
  DESIGN_MAX_TWEAKS,
  DESIGN_NAME_MAX,
  DESIGN_SIZE,
  DESIGN_TWEAK_KINDS,
  type DesignEdit,
  type DesignFound,
  DesignGrid,
  DesignGuide,
  DesignPage,
  type DesignSticky,
  DesignScreen,
  DesignSystemUse,
  DesignTweak,
  FIRST_PAGE,
  GUIDE_ID,
  linksIn,
  pageOf,
  pagesOf,
  TWEAK_ID,
  TWEAK_OPTION,
  TWEAK_UNIT,
  tweakValue,
} from "@aftermath/contracts";
import { Schema } from "effect";
import { escapeHtml, escapeRegExp, grouped, movedElement, plainFragment, plainStyle, replaced, reworded, styled, ungrouped, withCopy, withoutElement, withPart } from "./screen-html.js";

/*
 * A design's files: `canvas.json` (its pages, tweaks and screens, their places and sizes) and one
 * HTML file per drawn screen, `<screen id>.html`. Pure: a change gives the new canvas and the files
 * it writes or drops; `service.ts` stores them.
 */

const Canvas = Schema.Struct({
  pages: Schema.Array(DesignPage),
  tweaks: Schema.Array(DesignTweak),
  guides: Schema.Array(DesignGuide),
  grid: Schema.optionalKey(DesignGrid),
  system: Schema.optionalKey(DesignSystemUse),
  screens: Schema.Array(DesignScreen),
});
export type Canvas = typeof Canvas.Type;
/** As stored: a design made before one of these has none. */
const StoredCanvas = Schema.Struct({
  ...Canvas.fields,
  pages: Schema.optionalKey(Schema.Array(DesignPage)),
  tweaks: Schema.optionalKey(Schema.Array(DesignTweak)),
  guides: Schema.optionalKey(Schema.Array(DesignGuide)),
});
export const EMPTY_CANVAS: Canvas = { pages: [], tweaks: [], guides: [], screens: [] };
/** Between two screens side by side, and between two rows. */
const GAP = 80;
const ROW_GAP = 120;
/** Screens in a row once they are arranged. */
const ROW_WIDTH = 4000;
const PLACE_MAX = 100_000;

export type DesignChange =
  | Exclude<DesignEdit, { do: "system" }>
  /** The design system as it is now, or none. */
  | { readonly do: "use-system"; readonly system: DesignSystemUse | null }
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
      readonly locked?: boolean;
      readonly group?: string;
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
  locked: (names: ReadonlyArray<string>) => `${names.join(", ")} ${names.length === 1 ? "is" : "are"} locked. Unlock ${names.length === 1 ? "it" : "them"} first, and only if the owner asked for this change.`,
  noElement: (selector: string) => `There is no element ${selector === "" ? "there" : `"${selector}"`} in that screen's HTML: its path is wrong, or a script makes it. Read the screen, or change it with design_edit.`,
  style: "Styles are CSS properties and their values, such as font-size: 18px, without ; { } < or >.",
  notFound: (text: string) => `"${text}" is on no screen that can be changed.`,
  guide: "A guide is upright (x) or level (y), at a whole number of CSS pixels on its page.",
  noGuide: (id: string) => `There is no guide "${id}".`,
  tooManyGuides: `Too many guides: at most ${DESIGN_MAX_GUIDES}.`,
  grid: `A grid has 1 to ${DESIGN_GRID_LIMITS.columns} columns, a margin up to ${DESIGN_GRID_LIMITS.margin} and a gutter up to ${DESIGN_GRID_LIMITS.gutter}, in whole CSS pixels.`,
  size: `width and height are whole numbers from ${DESIGN_SIZE.min} to ${DESIGN_SIZE.max}.`,
  place: "x and y are whole numbers, in CSS pixels.",
  noScreen: (screen: string, canvas: Canvas) => `There is no screen "${screen}". The screens: ${canvas.screens.map((s) => s.name).join(", ") || "none"}.`,
  notDrawn: (screen: string) => `"${screen}" is not drawn yet. Draw it with design_screen.`,
  noGroup: "Those elements are not side by side in one element of that screen's HTML.",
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
/** What there is none of is not written. */
export const canvasText = ({ pages, tweaks, guides, grid, system, screens }: Canvas): string =>
  `${JSON.stringify({ ...(pages.length === 0 ? {} : { pages }), ...(tweaks.length === 0 ? {} : { tweaks }), ...(guides.length === 0 ? {} : { guides }), ...(grid === undefined ? {} : { grid }), ...(system === undefined ? {} : { system }), screens }, null, 2)}\n`;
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
  const shown = onPage(canvas, page).filter((one) => one.hidden !== true);
  const fixed = shown.filter((one) => one.locked === true);
  let x = 0;
  let y = 0;
  let tall = 0;
  for (const s of shown.filter((one) => one.locked !== true).sort((a, b) => a.y - b.y || a.x - b.x)) {
    for (;;) {
      if (x > 0 && x + s.width > ROW_WIDTH) {
        x = 0;
        y += Math.max(tall, 1) + ROW_GAP;
        tall = 0;
      }
      // Round a locked one, which stays where it is.
      const inWay = fixed.find((f) => x < f.x + f.width + GAP && f.x < x + s.width + GAP && y < f.y + f.height && f.y < y + s.height);
      if (inWay === undefined) break;
      x = inWay.x + inWay.width + GAP;
      tall = Math.max(tall, inWay.y + inWay.height - y);
    }
    places.set(s.id, { x, y });
    x += s.width + GAP;
    tall = Math.max(tall, s.height);
  }
  return { ...canvas, screens: canvas.screens.map((s) => ({ ...s, ...places.get(s.id) })) };
};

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
/** Refuses what would change a locked screen. */
const unlocked = (screens: ReadonlyArray<DesignScreen>): void => {
  const locked = screens.filter((s) => s.locked === true);
  if (locked.length > 0) throw new DesignRefused(DESIGN_COPY.locked(locked.map((s) => s.name)));
};
const wholeIn = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;
/** The drawn screens the words are looked for in: these, or every one. */
const drawnOf = (canvas: Canvas, wanted: ReadonlyArray<string> | undefined): DesignScreen[] => {
  const named = wanted?.map((w) => {
    const s = find(canvas, w);
    if (s === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(w, canvas));
    return s;
  });
  return (named ?? canvas.screens).filter((s) => s.rev !== null);
};
/** Where the words are, by screen. */
export const findWords = (canvas: Canvas, text: string, matchCase: boolean, read: (file: string) => string, wanted?: ReadonlyArray<string>): DesignFound[] =>
  drawnOf(canvas, wanted).flatMap((s) => {
    const { count, around } = replaced(read(screenFile(s.id)), text, "", matchCase);
    return count === 0 ? [] : [{ screen: s.id, name: s.name, count, around, locked: s.locked === true }];
  });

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
    unlocked(gone);
    const left = canvas.screens.filter((s) => !gone.includes(s)).map((s) => ({ ...s, page: pageOf(canvas, s) }));
    return { canvas: { ...canvas, pages: canvas.pages.filter((p) => p.id !== page.id), guides: canvas.guides.filter((g) => g.page !== page.id), screens: left }, files: new Map(gone.map((s) => [screenFile(s.id), null])) };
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
  if (change.do === "guide") {
    if (!GUIDE_ID.test(change.guide) || !wholeIn(change.at, -PLACE_MAX, PLACE_MAX)) throw new DesignRefused(DESIGN_COPY.guide);
    const next: DesignGuide = { id: change.guide, page: pageNamed(canvas, change.page).id, axis: change.axis, at: change.at };
    const there = canvas.guides.some((g) => g.id === next.id);
    if (!there && canvas.guides.length >= DESIGN_MAX_GUIDES) throw new DesignRefused(DESIGN_COPY.tooManyGuides);
    return { canvas: { ...canvas, guides: there ? canvas.guides.map((g) => (g.id === next.id ? next : g)) : [...canvas.guides, next] }, files: NONE };
  }
  if (change.do === "remove-guide") {
    if (!canvas.guides.some((g) => g.id === change.guide)) throw new DesignRefused(DESIGN_COPY.noGuide(change.guide));
    return { canvas: { ...canvas, guides: canvas.guides.filter((g) => g.id !== change.guide) }, files: NONE };
  }
  if (change.do === "grid") {
    const { grid: _, ...rest } = canvas;
    const { grid } = change;
    if (grid !== null && !(wholeIn(grid.columns, 1, DESIGN_GRID_LIMITS.columns) && wholeIn(grid.margin, 0, DESIGN_GRID_LIMITS.margin) && wholeIn(grid.gutter, 0, DESIGN_GRID_LIMITS.gutter))) throw new DesignRefused(DESIGN_COPY.grid);
    return { canvas: { ...rest, ...(grid === null ? {} : { grid }) }, files: NONE };
  }
  if (change.do === "use-system") {
    const { system: _, ...rest } = canvas;
    return { canvas: { ...rest, ...(change.system === null ? {} : { system: change.system }) }, files: NONE };
  }
  if (change.do === "replace") {
    const files = new Map<string, string>();
    let next = canvas;
    for (const s of drawnOf(canvas, change.screens)) {
      if (s.locked === true) continue;
      const done = replaced(read(screenFile(s.id)), change.from, change.to, change.matchCase === true);
      if (done.count === 0) continue;
      files.set(screenFile(s.id), done.html);
      next = swap(next, { ...s, rev: revOf(done.html) });
    }
    if (files.size === 0) throw new DesignRefused(DESIGN_COPY.notFound(change.from));
    return { canvas: next, files };
  }
  const known = find(canvas, change.screen);
  // A copy of a locked screen is another one; the lock itself comes off.
  if (known !== undefined && change.do !== "duplicate" && !(change.do === "screen" && change.locked === false)) unlocked([known]);
  if (change.do === "screen") {
    const html = "html" in change ? change.html : undefined;
    const wanted = nameOf(change.screen);
    if (known === undefined && (wanted === "" || html === undefined)) throw new DesignRefused(DESIGN_COPY.noScreen(wanted, canvas));
    const page = change.page === undefined ? undefined : pageNamed(canvas, change.page).id;
    const base = known === undefined ? add(canvas, wanted, page ?? pagesOf(canvas)[0]!.id, change) : canvas;
    const at = known ?? base.screens.at(-1)!;
    // On another page it goes after what is there, unless it is told where.
    const moved = known !== undefined && page !== undefined && page !== pageOf(canvas, known) ? add({ ...canvas, screens: canvas.screens.filter((s) => s !== known) }, known.name, page, known).screens.at(-1)! : at;
    const { hidden: wasHidden, locked: wasLocked, group: oldGroup, ...rest } = at;
    const hidden = change.hidden ?? wasHidden === true;
    const locked = change.locked ?? wasLocked === true;
    const group = change.group === undefined ? oldGroup : nameOf(change.group);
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
      ...(locked ? { locked } : {}),
      ...(group === undefined || group === "" ? {} : { group }),
    };
    return { canvas: swap(base, next), files: html === undefined ? NONE : new Map([[screenFile(at.id), html]]) };
  }
  if (known === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(change.screen, canvas));
  if (change.do === "remove") {
    return { canvas: { ...canvas, screens: canvas.screens.filter((s) => s.id !== known.id) }, files: new Map([[screenFile(known.id), null]]) };
  }
  if (change.do === "duplicate") {
    const next = add(canvas, nameOf(`${known.name} copy`), change.page === undefined ? pageOf(canvas, known) : pageNamed(canvas, change.page).id, known);
    const beside = next.screens.at(-1)!;
    const copy = { ...beside, x: placeOf(change.x, beside.x), y: placeOf(change.y, beside.y), rev: known.rev };
    return { canvas: swap(next, copy), files: known.rev === null ? NONE : new Map([[screenFile(copy.id), read(screenFile(known.id))]]) };
  }
  if (known.rev === null) throw new DesignRefused(DESIGN_COPY.notDrawn(known.name));
  const source = read(screenFile(known.id));
  const written = (html: string): DesignResult => ({ canvas: swap(canvas, { ...known, rev: revOf(html) }), files: new Map([[screenFile(known.id), html]]) });
  if (change.do === "words") {
    const place = change.selector === undefined ? wordsIn(source, change.from) : null;
    // In the element they were picked in, never the same words elsewhere.
    const next = change.selector !== undefined ? reworded(source, cleanSelector(change.selector), change.from, change.to) : place === null ? null : source.slice(0, place[0]) + escapeHtml(change.to.trim()) + source.slice(place[1]);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noMatch);
    return written(next);
  }
  if (change.do === "style") {
    if (Object.keys(change.set).length === 0 || change.selectors.length === 0 || !plainStyle(change.set)) throw new DesignRefused(DESIGN_COPY.style);
    return written(
      change.selectors.map(cleanSelector).reduce((html, selector) => {
        const next = styled(html, selector, change.set);
        if (next === null) throw new DesignRefused(DESIGN_COPY.noElement(selector));
        return next;
      }, source),
    );
  }
  if (change.do === "remove-element" || change.do === "duplicate-element") {
    const selector = cleanSelector(change.selector);
    const next = (change.do === "remove-element" ? withoutElement : withCopy)(source, selector);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noElement(selector));
    return written(next);
  }
  if (change.do === "move-element") {
    const selector = cleanSelector(change.selector);
    const next = movedElement(source, selector, change.by);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noElement(selector));
    return written(next);
  }
  if (change.do === "group-elements") {
    if (!plainStyle(change.set)) throw new DesignRefused(DESIGN_COPY.style);
    const next = grouped(source, change.selectors.map(cleanSelector), change.set);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noGroup);
    return written(next);
  }
  if (change.do === "ungroup-element") {
    const selector = cleanSelector(change.selector);
    const next = ungrouped(source, selector);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noElement(selector));
    return written(next);
  }
  if (change.do === "insert-element") {
    const part = plainFragment(change.html).trim();
    const after = change.after === undefined ? undefined : cleanSelector(change.after);
    const next = part === "" ? null : withPart(source, part, after);
    if (next === null) throw new DesignRefused(DESIGN_COPY.noElement(after ?? ""));
    return written(next);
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

/** What a share shows on its one canvas: the drawn screens, one page under the other, with the owner's notes beside them. */
export const shareLayout = (canvas: Canvas, stickies: ReadonlyArray<DesignSticky> = []): { readonly screens: DesignScreen[]; readonly stickies: DesignSticky[] } => {
  let top = 0;
  const all: { readonly screens: DesignScreen[]; readonly stickies: DesignSticky[] } = { screens: [], stickies: [] };
  for (const p of pagesOf(canvas)) {
    const shown = onPage(canvas, p.id).filter((s) => s.rev !== null && s.hidden !== true);
    const notes = stickies.filter((s) => s.page === p.id);
    const boxes = [...shown, ...notes];
    if (boxes.length === 0) continue;
    const by = top - Math.min(...boxes.map((s) => s.y));
    all.screens.push(...shown.map((s) => ({ ...s, y: Math.round(s.y + by) })));
    all.stickies.push(...notes.map((s) => ({ ...s, y: Math.round(s.y + by) })));
    top = Math.max(...boxes.map((s) => s.y + by + s.height)) + 2 * ROW_GAP;
  }
  return all;
};
