import { type DefaultTreeAdapterMap, parse, parseFragment } from "parse5";

/*
 * A screen's HTML changed by hand: the element the canvas picked is found by its path as the page
 * itself told it (`design-picker.ts`), and only its own characters are written over, so the rest
 * stays as the agent wrote it. The page is read as a browser reads it (parse5). Pure.
 */

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];

/** One step of a picked path: `#id`, `div` or `li:nth-of-type(2)`. */
const STEP = /^(?:#([A-Za-z][\w-]*)|([a-zA-Z][\w-]*)(?::nth-of-type\((\d+)\))?)$/;

export const isElement = (node: Node): node is Element => "tagName" in node;
const elementsIn = (node: Node): Element[] => ("childNodes" in node ? node.childNodes.filter(isElement) : []);
const attr = (el: Element, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
const walk = (node: Node, see: (node: Node) => void): void => {
  see(node);
  if ("childNodes" in node) for (const child of node.childNodes) walk(child, see);
};
const read = (html: string) => parse(html, { sourceCodeLocationInfo: true });
const bodyOf = (html: string): { readonly document: Node; readonly body: Element | undefined } => {
  const document = read(html);
  const root = elementsIn(document).find((e) => e.tagName === "html");
  return { document, body: root === undefined ? undefined : elementsIn(root).find((e) => e.tagName === "body") };
};

/** The element at a picked path in the page as it is written (of several with one id the first, as a browser finds it: a copy stands after its own); null when a script made it, or it is gone. */
const elementAt = (html: string, selector: string): Element | null => elementOf(bodyOf(html), selector);
/** The same in a page read already: two found in one reading can be told apart. */
const elementOf = ({ document, body }: ReturnType<typeof bodyOf>, selector: string): Element | null => {
  if (body === undefined || selector === "") return null;
  let at: Element = body;
  for (const [i, text] of selector.split(" > ").entries()) {
    const step = STEP.exec(text.trim());
    if (step === null) return null;
    let next: Element | undefined;
    if (step[1] !== undefined) {
      if (i > 0) return null;
      const all: Element[] = [];
      walk(document, (n) => void (isElement(n) && attr(n, "id") === step[1] && all.push(n)));
      next = all[0];
    } else {
      const same = elementsIn(at).filter((e) => e.tagName.toLowerCase() === step[2]!.toLowerCase());
      next = step[3] === undefined ? (same.length === 1 ? same[0] : undefined) : same[Number(step[3]) - 1];
    }
    if (next === undefined) return null;
    at = next;
  }
  return at;
};

/** Where it stands in the text, both ends; null for one the parser put there itself. */
const placeOf = (el: Element | null): { readonly start: number; readonly end: number } | null => {
  const at = el?.sourceCodeLocation;
  return at == null || !("startOffset" in at) ? null : { start: at.startOffset, end: at.endOffset };
};

/** `style`'s text as its properties, in order; what is not one is left out. */
export const declarations = (style: string): Map<string, string> => {
  const out = new Map<string, string>();
  let from = 0;
  let depth = 0;
  let quote = "";
  const take = (to: number): void => {
    const one = style.slice(from, to);
    const colon = one.indexOf(":");
    if (colon > 0) {
      const name = one.slice(0, colon).trim();
      const value = one.slice(colon + 1).trim();
      if (name !== "" && value !== "") out.set(name.startsWith("--") ? name : name.toLowerCase(), value);
    }
    from = to + 1;
  };
  for (let i = 0; i < style.length; i++) {
    const c = style[i]!;
    if (c === "\\") i++;
    else if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) take(i);
  }
  take(style.length);
  return out;
};

const PROPERTY = /^-{0,2}[a-z][a-z0-9-]{0,60}$/;
const VALUE = /^[^;{}<>\\\n\r]{0,300}$/;
/** Whether these are properties and values that stay inside a `style`. */
export const plainStyle = (set: Readonly<Record<string, string>>): boolean => Object.entries(set).every(([name, value]) => PROPERTY.test(name) && VALUE.test(value) && balanced(value));
const balanced = (value: string): boolean => {
  let depth = 0;
  for (const c of value.replace(/"[^"]*"|'[^']*'/g, "")) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
    else if (c === '"' || c === "'") return false;
  }
  return depth === 0;
};

const inAttribute = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** The screen with these properties set on the element itself; null when it is not in the text. */
export const styled = (html: string, selector: string, set: Readonly<Record<string, string>>): string | null => {
  const el = elementAt(html, selector);
  const tag = el?.sourceCodeLocation != null && "startTag" in el.sourceCodeLocation ? el.sourceCodeLocation.startTag : el?.sourceCodeLocation;
  if (el === null || tag == null) return null;
  const own = declarations(attr(el, "style") ?? "");
  for (const [name, value] of Object.entries(set)) {
    // Set last, so it wins over a shorthand before it.
    own.delete(name);
    if (value.trim() !== "") own.set(name, value.trim());
  }
  const text = [...own].map(([name, value]) => `${name}: ${value}`).join("; ");
  const at = "attrs" in tag ? (tag.attrs as Readonly<Record<string, { readonly startOffset: number; readonly endOffset: number }>> | undefined)?.["style"] : undefined;
  if (at !== undefined) return text === "" ? html.slice(0, at.startOffset).trimEnd() + html.slice(at.endOffset) : `${html.slice(0, at.startOffset)}style="${inAttribute(text)}"${html.slice(at.endOffset)}`;
  if (text === "") return html;
  const name = /^<[^\s/>]+/.exec(html.slice(tag.startOffset))?.[0].length ?? 0;
  const after = tag.startOffset + name;
  return `${html.slice(0, after)} style="${inAttribute(text)}"${html.slice(after)}`;
};

export const elementHtml = (html: string, selector: string): string | null => {
  const at = placeOf(elementAt(html, selector));
  return at === null ? null : html.slice(at.start, at.end);
};
export const withoutElement = (html: string, selector: string): string | null => {
  const at = placeOf(elementAt(html, selector));
  return at === null ? null : html.slice(0, at.start) + html.slice(at.end);
};
/** A copy of it right after it. */
export const withCopy = (html: string, selector: string): string | null => {
  const at = placeOf(elementAt(html, selector));
  return at === null ? null : html.slice(0, at.end) + html.slice(at.start, at.end) + html.slice(at.end);
};
/** Not a layer: the canvas passes over these when it counts siblings (`design-picker.ts`). */
const NO_LAYER = new Set(["script", "style", "link", "meta", "template", "br"]);
/** The element `by` places on among its siblings, or back; null when it, or where it goes, is not in the text. */
export const movedElement = (html: string, selector: string, by: number): string | null => {
  const el = elementAt(html, selector);
  const own = placeOf(el);
  if (el === null || own === null || el.parentNode === null) return null;
  const all = elementsIn(el.parentNode).filter((e) => !NO_LAYER.has(e.tagName));
  const from = all.indexOf(el);
  const to = Math.max(0, Math.min(all.length - 1, from + Math.trunc(by)));
  const there = placeOf(all[to] ?? null);
  if (from === -1 || there === null) return null;
  const text = html.slice(own.start, own.end);
  if (to > from) return html.slice(0, own.start) + html.slice(own.end, there.end) + text + html.slice(there.end);
  if (to < from) return html.slice(0, there.start) + text + html.slice(there.start, own.start) + html.slice(own.end);
  return html;
};

/** What only its own kinds of element may stand in, or be taken out of (`design-picker.ts` knows the same). */
const NO_GROUP = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup", "select", "svg", "ul", "ol", "dl"]);
/** What is in these cannot stand where they do. */
const NO_UNGROUP = new Set(["td", "th", "caption", "option", "optgroup"]);
/** Siblings put in one element, where the first stands; what is between two of them comes along unless it is a layer. Null when they are not siblings, or not in the text. */
export const grouped = (html: string, selectors: readonly string[], set: Readonly<Record<string, string>>): string | null => {
  const page = bodyOf(html);
  const found = selectors.map((s) => elementOf(page, s));
  const parent = found[0]?.parentNode;
  if (parent == null || !isElement(parent) || NO_GROUP.has(parent.tagName) || parent.namespaceURI.endsWith("svg") || new Set(found).size !== found.length) return null;
  const layers = elementsIn(parent).filter((e) => !NO_LAYER.has(e.tagName));
  const all = layers.filter((e) => found.includes(e));
  const places = all.map(placeOf);
  if (all.length < found.length || places.some((p) => p === null)) return null;
  const parts = places.map((p, i): readonly [number, number] => [p!.start, layers.indexOf(all[i]!) + 1 === layers.indexOf(all[i + 1]!) ? places[i + 1]!.start : p!.end]);
  let inWords = false;
  for (let at: Node | null = parent; at !== null && isElement(at); at = at.parentNode) inWords ||= at.tagName === "p";
  // A paragraph ends where a div begins.
  const tag = inWords ? "span" : "div";
  const style = Object.entries(set).map(([name, value]) => `${name}: ${value.trim()}`).join("; ");
  let rest = "";
  let end = parts[0]![0];
  for (const [from, to] of parts) {
    rest += html.slice(end, from);
    end = to;
  }
  return `${html.slice(0, parts[0]![0])}<${tag}${style === "" ? "" : ` style="${inAttribute(style)}"`}>${parts.map(([from, to]) => html.slice(from, to)).join("")}</${tag}>${rest}${html.slice(end)}`;
};
/** What is in an element, in its place; null when nothing is, or it cannot do without. */
export const ungrouped = (html: string, selector: string): string | null => {
  const el = elementAt(html, selector);
  const own = placeOf(el);
  const at = el?.sourceCodeLocation;
  if (el === null || own === null || at == null || !("startTag" in at) || at.startTag == null || NO_GROUP.has(el.tagName) || NO_UNGROUP.has(el.tagName) || !elementsIn(el).some((e) => !NO_LAYER.has(e.tagName))) return null;
  return html.slice(0, own.start) + html.slice(at.startTag.endOffset, at.endTag?.startOffset ?? own.end) + html.slice(own.end);
};

const UNPASTED = new Set(["script", "iframe", "frame", "object", "embed", "link", "meta", "base", "noscript"]);
/** Pasted HTML without what runs or loads a page; the rest stays as it was written. */
export const plainFragment = (html: string): string => {
  const cuts: [number, number][] = [];
  walk(parseFragment(html, { sourceCodeLocationInfo: true }), (node) => {
    if (!isElement(node) || node.sourceCodeLocation == null) return;
    const at = node.sourceCodeLocation;
    if (UNPASTED.has(node.tagName.toLowerCase())) return void cuts.push([at.startOffset, at.endOffset]);
    for (const a of node.attrs) {
      const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
      const place = at.attrs?.[name];
      if (place !== undefined && (/^on/i.test(a.name) || a.name === "srcdoc" || /^javascript:/i.test(a.value.replace(/\s/g, "")))) cuts.push([place.startOffset, place.endOffset]);
    }
  });
  let end = 0;
  let out = "";
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue;
    out += html.slice(end, Math.max(end, from));
    end = to;
  }
  return out + html.slice(end);
};
/** The screen with `part` right after the element at `after`; without one, at the end of what holds the page. */
export const withPart = (html: string, part: string, after: string | undefined): string | null => {
  if (after !== undefined) {
    const at = placeOf(elementAt(html, after));
    return at === null ? null : html.slice(0, at.end) + part + html.slice(at.end);
  }
  const { body } = bodyOf(html);
  if (body === undefined) return null;
  const all = elementsIn(body).filter((e) => !NO_LAYER.has(e.tagName));
  const last = all.length === 1 ? (elementsIn(all[0]!).findLast((e) => !NO_LAYER.has(e.tagName)) ?? all[0]) : all.at(-1);
  const end = placeOf(last ?? null)?.end ?? body.sourceCodeLocation?.endTag?.startOffset ?? html.length;
  return html.slice(0, end) + part + html.slice(end);
};
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** Other words where these stand in an element, however they are written there (`&nbsp;`); null unless they are there once. */
export const reworded = (html: string, selector: string, from: string, to: string): string | null => {
  const el = elementAt(html, selector);
  const spots: (readonly [number, number])[] = [];
  if (el !== null && from.trim() !== "") {
    walk(el, (n) => {
      if (n.nodeName !== "#text" || !("value" in n) || n.sourceCodeLocation == null || oneLine(n.value) !== oneLine(from)) return;
      const text = html.slice(n.sourceCodeLocation.startOffset, n.sourceCodeLocation.endOffset);
      spots.push([n.sourceCodeLocation.startOffset + text.length - text.trimStart().length, n.sourceCodeLocation.startOffset + text.trimEnd().length]);
    });
  }
  return spots.length === 1 ? html.slice(0, spots[0]![0]) + escapeHtml(to.trim()) + html.slice(spots[0]![1]) : null;
};
export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UNSEEN = new Set(["script", "style", "title", "template", "noscript"]);
const AROUND = 24;

/** The words wherever they stand in what one reads of the page: how often, the text around the first, and the page with `to` in their place. */
export const replaced = (html: string, from: string, to: string, matchCase: boolean): { readonly count: number; readonly around: string; readonly html: string } => {
  const words = escapeHtml(from).split(/\s+/).map(escapeRegExp).join("\\s+");
  if (from.trim() === "") return { count: 0, around: "", html };
  const pattern = new RegExp(words, matchCase ? "g" : "gi");
  const spots: [number, number][] = [];
  let around = "";
  const see = (node: Node): void => {
    if (isElement(node) && UNSEEN.has(node.tagName)) return;
    if (node.nodeName === "#text" && node.sourceCodeLocation != null) {
      const { startOffset, endOffset } = node.sourceCodeLocation;
      const text = html.slice(startOffset, endOffset);
      for (const m of text.matchAll(pattern)) {
        if (spots.length === 0) around = text.slice(Math.max(0, m.index - AROUND), m.index + m[0].length + AROUND).replace(/\s+/g, " ").trim();
        spots.push([startOffset + m.index, startOffset + m.index + m[0].length]);
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) see(child);
  };
  see(read(html));
  let out = html;
  for (const [start, end] of spots.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + escapeHtml(to) + out.slice(end);
  return { count: spots.length, around: around.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&"), html: out };
};
