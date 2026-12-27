import { cleanSelector, cleanTarget, DESIGN_TARGET_KINDS, DesignTarget, type DesignTweak, type GrantedScreen, tweakCss } from "@aftermath/contracts";
import { Schema } from "effect";
import type { Box, CanvasView } from "./canvas-view";

/*
 * What is under a point of a design's screen, its outline, and what is said to it. The screen's page is a sandboxed frame of another
 * origin, so it is asked: the server adds a small script to it (`design-picker.ts`) that answers
 * with the element's words, kind, path and box. The page is an agent's: an answer is checked and
 * cut, and none (a page that broke its scripts) still leaves the point.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Picked {
  readonly target: DesignTarget;
  /** In the screen's CSS pixels, within the screen. */
  readonly box: Box;
}

const ANSWER_MS = 300;
const ORDER_TRIES = 4;
const Shown = Schema.Struct({
  label: Schema.String,
  kind: Schema.Literals(DESIGN_TARGET_KINDS),
  selector: Schema.String,
  box: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite }),
});
const Answer = Schema.Struct({ aftermath: Schema.Literal("picked"), n: Schema.Number, target: Schema.NullOr(Shown) });
const decode = Schema.decodeUnknownOption(Answer);

/** The box cut to a screen of this size. */
export const within = (box: Box, screen: { readonly width: number; readonly height: number }): Box => {
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  return { x, y, width: Math.max(0, Math.min(screen.width, box.x + box.width) - x), height: Math.max(0, Math.min(screen.height, box.y + box.height) - y) };
};

/** An answer to question `n`, checked; undefined: not one. */
export const pickedOf = (data: unknown, n: number, screen: { readonly width: number; readonly height: number }): Picked | null | undefined => {
  const answer = decode(data);
  if (answer._tag === "None" || answer.value.n !== n) return undefined;
  const { target } = answer.value;
  if (target === null) return null;
  const { box, ...rest } = target;
  return { target: cleanTarget(rest), box: within(box, screen) };
};

/** The screen at a point of the viewport and the place in it, in its CSS pixels; the last drawn is on top. */
export const screenAt = (screens: readonly GrantedScreen[], view: CanvasView, at: Point): { readonly screen: GrantedScreen; readonly point: Point } | null => {
  const x = (at.x - view.x) / view.scale;
  const y = (at.y - view.y) / view.scale;
  const screen = screens.findLast((s) => x >= s.x && x <= s.x + s.width && y >= s.y && y <= s.y + s.height);
  return screen === undefined ? null : { screen, point: { x: x - screen.x, y: y - screen.y } };
};

let asked = 0;
/** Asks a screen's page; what `read` makes of its answer, or null when none comes (`undefined`: not the answer). */
const ask = <A>(frame: HTMLIFrameElement | null | undefined, question: Record<string, unknown>, read: (data: unknown, n: number) => A | null | undefined): Promise<A | null> => {
  const page = frame?.contentWindow;
  if (page == null) return Promise.resolve(null);
  const n = ++asked;
  return new Promise((resolve) => {
    const done = (answer: A | null): void => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(answer);
    };
    const onMessage = (e: MessageEvent): void => {
      if (e.source !== page) return;
      const answer = read(e.data, n);
      if (answer !== undefined) done(answer);
    };
    const timer = window.setTimeout(() => done(null), ANSWER_MS);
    window.addEventListener("message", onMessage);
    // The page's origin is opaque: "*" is the only target that reaches it, and it holds nothing secret.
    page.postMessage({ ...question, n }, "*");
  });
};

/** `deep`: what is under the pointer itself, inside a button too. */
export const pickAt = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, point: Point, deep = false): Promise<Picked | null> =>
  ask(frame, { aftermath: "pick", x: point.x, y: point.y, deep }, (data, n) => pickedOf(data, n, screen));

/** One element of a screen in the Layers panel; `depth` 0 is at the top. */
export interface Layer extends Picked {
  readonly name: string;
  readonly depth: number;
}
const Outline = Schema.Struct({
  aftermath: Schema.Literal("outlined"),
  n: Schema.Number,
  nodes: Schema.Array(Schema.Struct({ ...Shown.fields, tag: Schema.String, depth: Schema.Finite })),
});
const decodeOutline = Schema.decodeUnknownOption(Outline);
const OUTLINE_MAX = 300;
const TAGS: Readonly<Record<string, string>> = { ul: "List", ol: "List", li: "Item", nav: "Navigation", header: "Header", footer: "Footer", main: "Main", section: "Section", form: "Form", article: "Article", aside: "Aside", table: "Table", tr: "Row" };

export const layersOf = (data: unknown, n: number, screen: { readonly width: number; readonly height: number }): Layer[] | undefined => {
  const answer = decodeOutline(data);
  if (answer._tag === "None" || answer.value.n !== n) return undefined;
  return answer.value.nodes.slice(0, OUTLINE_MAX).map(({ box, tag, depth, ...rest }) => {
    const target = cleanTarget(rest);
    return { target, box: within(box, screen), depth: Math.max(0, Math.min(12, Math.trunc(depth))), name: target.label !== "" ? target.label : (TAGS[tag] ?? (target.kind === "area" ? "Group" : target.kind.replace(/^./, (c) => c.toUpperCase()))) };
  });
};
export const askLayers = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen): Promise<Layer[] | null> =>
  ask(frame, { aftermath: "outline" }, (data, n) => layersOf(data, n, screen));

/** What is around an element: what holds it, what is in it, or what stands beside it (`siblings`: itself too). */
export const askNear = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, path: string, how: "parent" | "children" | "siblings" | "next" | "previous"): Promise<Layer[] | null> =>
  ask(frame, { aftermath: "near", path, how }, (data, n) => layersOf(data, n, screen));
/** Everything under a point, the innermost first. */
export const askStack = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, point: Point): Promise<Layer[] | null> =>
  ask(frame, { aftermath: "stack", x: point.x, y: point.y }, (data, n) => layersOf(data, n, screen));
/** Moves an element among its siblings before that is stored: the element as it is then; `"end"`: it is at the end already. */
export const previewOrder = async (frame: () => HTMLIFrameElement | null | undefined, screen: GrantedScreen, path: string, by: number): Promise<Layer | "end" | null> => {
  const key = crypto.randomUUID();
  // A page drawn anew just then never heard it: the one there now is asked.
  for (let i = 0; i < ORDER_TRIES; i++) {
    const now = await ask(frame(), { aftermath: "reorder", path, by, key }, (data, n) => layersOf(data, n, screen));
    if (now !== null) return now[0] ?? "end";
  }
  return null;
};

const Dropped = Schema.Struct({ aftermath: Schema.Literal("dropped"), n: Schema.Number, at: Schema.NullOr(Schema.Struct({ by: Schema.Finite, line: Shown.fields.box })) });
const decodeDropped = Schema.decodeUnknownOption(Dropped);
/** Where an element let go at a point goes among its siblings: how many places on, and the line there. */
export const askDrop = (frame: HTMLIFrameElement | null | undefined, path: string, point: Point): Promise<{ readonly by: number; readonly line: Box } | null> =>
  ask(frame, { aftermath: "drop", path, x: point.x, y: point.y }, (data, n) => {
    const answer = decodeDropped(data);
    return answer._tag === "None" || answer.value.n !== n ? undefined : answer.value.at === null ? null : { by: Math.trunc(answer.value.at.by), line: answer.value.at.line };
  });

const Styles = Schema.Record(Schema.String, Schema.String);
const STYLE_MAX = 400;
const cutStyles = (all: Readonly<Record<string, string>>): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(all).slice(0, 40).map(([name, value]) => [name.slice(0, 60), value.slice(0, STYLE_MAX)]));

const Grouped = Schema.Struct({
  aftermath: Schema.Literal("grouped"),
  n: Schema.Number,
  made: Schema.NullOr(Schema.Struct({ nodes: Outline.fields.nodes, set: Styles, each: Schema.Array(Schema.Struct({ selector: Schema.String, set: Styles })) })),
});
const decodeGrouped = Schema.decodeUnknownOption(Grouped);
/** What a grouping comes to: the elements to take then, the group's own styles, and those that keep what was placed freely where it stood, by the paths from before. */
export interface Regrouped {
  readonly made: readonly Layer[];
  readonly set: Readonly<Record<string, string>>;
  readonly each: readonly { readonly selector: string; readonly set: Readonly<Record<string, string>> }[];
}
/** Groups siblings in the page, or takes a group apart, before that is stored; `"no"`: they are not side by side. */
export const previewGroup = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, how: "group" | "ungroup", paths: readonly string[], key: string): Promise<Regrouped | "no" | null> =>
  ask(frame, { aftermath: how, paths, key }, (data, n) => {
    const answer = decodeGrouped(data);
    if (answer._tag === "None" || answer.value.n !== n) return undefined;
    const { made } = answer.value;
    if (made === null) return "no";
    return { made: layersOf({ aftermath: "outlined", n, nodes: made.nodes }, n, screen) ?? [], set: cutStyles(made.set), each: made.each.slice(0, OUTLINE_MAX).map((e) => ({ selector: cleanSelector(e.selector), set: cutStyles(e.set) })) };
  });
/** Puts the page back as it was before the grouping of this key. */
export const dropGroup = (frame: HTMLIFrameElement | null | undefined, key: string): void => frame?.contentWindow?.postMessage({ aftermath: "ungrouped", key }, "*");

const WORDS_MAX = 2_000;
const Writing = Schema.Struct({ aftermath: Schema.Literal("writing"), n: Schema.Number, at: Schema.NullOr(Schema.Struct({ words: Schema.String, box: Shown.fields.box, line: Schema.Finite, room: Schema.Finite, style: Styles })) });
const decodeWriting = Schema.decodeUnknownOption(Writing);
/** An element's words where they stand in its screen, and how they look. */
export interface WordsAt {
  readonly words: string;
  readonly box: Box;
  /** One line of them, high. */
  readonly line: number;
  /** As wide as they can go. */
  readonly room: number;
  readonly style: Readonly<Record<string, string>>;
}
/** Hides an element's words to write them over, until `tellWords`; null: they are in several parts, or there are none. */
export const askWords = (frame: HTMLIFrameElement | null | undefined, path: string): Promise<WordsAt | null> =>
  ask(frame, { aftermath: "write", path }, (data, n) => {
    const answer = decodeWriting(data);
    if (answer._tag === "None" || answer.value.n !== n) return undefined;
    const { at } = answer.value;
    return at === null || at.words.length > WORDS_MAX ? null : { ...at, style: cutStyles(at.style) };
  });
/** Shows them again: these instead, or as they were. With `path`: words told before are not stored after all, these are there. */
export const tellWords = (frame: HTMLIFrameElement | null | undefined, to: string | null, path?: string): void => frame?.contentWindow?.postMessage({ aftermath: "wrote", to, ...(path === undefined ? {} : { path }) }, "*");

/** An element's styles: as they show, and those written on it itself (`""`: not). */
export interface Inspected {
  readonly box: Box;
  /** Not cut to its screen. */
  readonly full: Box;
  readonly shown: Readonly<Record<string, string>>;
  readonly own: Readonly<Record<string, string>>;
  /** How much of what it grows it goes by itself, where it is placed by its right or its middle. */
  readonly pull: Point;
  /** Another one asked about holds it. */
  readonly inside: boolean;
}
const InspectedAnswer = Schema.Struct({ aftermath: Schema.Literal("inspected"), n: Schema.Number, all: Schema.Array(Schema.NullOr(Schema.Struct({ box: Shown.fields.box, shown: Styles, own: Styles, pull: Schema.optional(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })), inside: Schema.optional(Schema.Boolean) }))) });
const decodeInspected = Schema.decodeUnknownOption(InspectedAnswer);
/** Every element asked for, or null when one is not there. */
export const inspectedOf = (data: unknown, n: number, names: readonly string[], count: number, screen: { readonly width: number; readonly height: number }): readonly Inspected[] | null | undefined => {
  const answer = decodeInspected(data);
  if (answer._tag === "None" || answer.value.n !== n) return undefined;
  const cut = (all: Readonly<Record<string, string>>) => Object.fromEntries(names.map((name) => [name, (all[name] ?? "").slice(0, STYLE_MAX)]));
  const found = answer.value.all.flatMap((one) => (one === null ? [] : [{ box: within(one.box, screen), full: one.box, shown: cut(one.shown), own: cut(one.own), pull: one.pull ?? { x: 0, y: 0 }, inside: one.inside === true }]));
  return found.length === count ? found : null;
};
export const inspect = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, selectors: readonly string[], names: readonly string[]): Promise<readonly Inspected[] | null> =>
  ask(frame, { aftermath: "inspect", selectors, names }, (data, n) => inspectedOf(data, n, names, selectors.length, screen));
/** Shows styles on elements before they are stored. */
export const previewStyle = (frame: HTMLIFrameElement | null | undefined, selectors: readonly string[], set: Readonly<Record<string, string>>): void => frame?.contentWindow?.postMessage({ aftermath: "style", selectors, set }, "*");

/** The tweaks as a screen's page takes them: `[id, css, value]`. */
const tweakValues = (tweaks: ReadonlyArray<DesignTweak>) => tweaks.map((t) => [t.id, tweakCss(t), t.value]);
/** A screen's URL with the values it starts with. */
export const withTweaks = (src: string, tweaks: ReadonlyArray<DesignTweak>): string => (tweaks.length === 0 ? src : `${src}#tweaks=${encodeURIComponent(JSON.stringify(tweakValues(tweaks)))}`);
export const sendTweaks = (frame: HTMLIFrameElement | null | undefined, tweaks: ReadonlyArray<DesignTweak>): void => frame?.contentWindow?.postMessage({ aftermath: "tweaks", values: tweakValues(tweaks) }, "*");
/** Elements the owner hid while looking: by their paths, as `cleanTarget` let them through. */
export const sendHidden = (frame: HTMLIFrameElement | null | undefined, selectors: ReadonlyArray<string>): void => frame?.contentWindow?.postMessage({ aftermath: "hide", selectors }, "*");

const Said = Schema.Union([
  Schema.Struct({ aftermath: Schema.Literal("go"), to: Schema.String }),
  Schema.Struct({ aftermath: Schema.Literal("key"), key: Schema.Literals(["Escape", "ArrowLeft", "ArrowRight"]) }),
]);
const decodeSaid = Schema.decodeUnknownOption(Said);
/** What a screen being played says on its own: a link was followed, or one of Play's keys pressed. */
export const saidOf = (data: unknown): typeof Said.Type | null => {
  const said = decodeSaid(data);
  return said._tag === "None" ? null : said.value;
};
