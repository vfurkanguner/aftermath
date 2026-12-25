import { cleanTarget, DESIGN_TARGET_KINDS, DesignTarget, type DesignTweak, type GrantedScreen, tweakCss } from "@aftermath/contracts";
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

export const pickAt = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, point: Point): Promise<Picked | null> =>
  ask(frame, { aftermath: "pick", x: point.x, y: point.y }, (data, n) => pickedOf(data, n, screen));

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

/** An element's styles: as they show, and those written on it itself (`""`: not). */
export interface Inspected {
  readonly box: Box;
  readonly shown: Readonly<Record<string, string>>;
  readonly own: Readonly<Record<string, string>>;
}
const Styles = Schema.Record(Schema.String, Schema.String);
const InspectedAnswer = Schema.Struct({ aftermath: Schema.Literal("inspected"), n: Schema.Number, all: Schema.Array(Schema.NullOr(Schema.Struct({ box: Shown.fields.box, shown: Styles, own: Styles }))) });
const decodeInspected = Schema.decodeUnknownOption(InspectedAnswer);
const STYLE_MAX = 400;
/** Every element asked for, or null when one is not there. */
export const inspectedOf = (data: unknown, n: number, names: readonly string[], count: number, screen: { readonly width: number; readonly height: number }): readonly Inspected[] | null | undefined => {
  const answer = decodeInspected(data);
  if (answer._tag === "None" || answer.value.n !== n) return undefined;
  const cut = (all: Readonly<Record<string, string>>) => Object.fromEntries(names.map((name) => [name, (all[name] ?? "").slice(0, STYLE_MAX)]));
  const found = answer.value.all.flatMap((one) => (one === null ? [] : [{ box: within(one.box, screen), shown: cut(one.shown), own: cut(one.own) }]));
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
