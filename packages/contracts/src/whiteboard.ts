import { Schema } from "effect";
import { EditRefused, freshId, round } from "./doc-edit.js";

/*
 * A whiteboard: notes, shapes, text, lines and drawings on one endless sheet, stored as
 * `whiteboard.json`. The owner and the agents change it with the same edits, applied here on both sides.
 * What each item looks like (`drawnItem`) is here too, so the panel and the page a share shows draw
 * the same board. Browser-safe and pure.
 */

export const WHITEBOARD_FILE = "whiteboard.json";
export const WHITEBOARD_MAX_ITEMS = 2000;
export const WHITEBOARD_EDITS_MAX = 400;
export const WHITEBOARD_TEXT_MAX = 4000;
/** Numbers in one pen line (x, y, x, y, …). */
export const WHITEBOARD_POINTS_MAX = 4000;
const REACH = 100_000;

export const WHITEBOARD_SHAPES = ["note", "box", "ellipse", "diamond", "text", "frame"] as const;
export const WHITEBOARD_LINES = ["line", "arrow"] as const;
export const WHITEBOARD_TYPES = [...WHITEBOARD_SHAPES, ...WHITEBOARD_LINES, "pen"] as const;
export type WhiteboardType = (typeof WHITEBOARD_TYPES)[number];
export const WHITEBOARD_COLORS = ["plain", "gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
export type WhiteboardColor = (typeof WHITEBOARD_COLORS)[number];

/** Place and size in board pixels. A line runs from x, y to x + w, y + h, or between what it joins. */
export const WhiteboardItem = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(WHITEBOARD_TYPES),
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.Finite,
  h: Schema.Finite,
  text: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.Literals(WHITEBOARD_COLORS)),
  /** A pen's line: x, y, x, y, … from its own x, y. */
  points: Schema.optionalKey(Schema.Array(Schema.Finite)),
  /** The items a line starts and ends at; it follows them. */
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
});
export type WhiteboardItem = typeof WhiteboardItem.Type;
const FIELDS = ["type", "x", "y", "w", "h", "text", "color", "points", "from", "to"] as const;
/** Fields of an item to change; null takes one away. */
const Fields = Schema.Struct({
  type: Schema.optionalKey(WhiteboardItem.fields.type),
  x: Schema.optionalKey(WhiteboardItem.fields.x),
  y: Schema.optionalKey(WhiteboardItem.fields.y),
  w: Schema.optionalKey(WhiteboardItem.fields.w),
  h: Schema.optionalKey(WhiteboardItem.fields.h),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  color: Schema.optionalKey(Schema.NullOr(Schema.Literals(WHITEBOARD_COLORS))),
  points: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Finite))),
  from: Schema.optionalKey(Schema.NullOr(Schema.String)),
  to: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
/** Back to front. */
export const Whiteboard = Schema.Struct({ items: Schema.Array(WhiteboardItem) });
export type Whiteboard = typeof Whiteboard.Type;
export const EMPTY_WHITEBOARD: Whiteboard = { items: [] };

export const WhiteboardEdit = Schema.Union([
  /** Puts items on the board, or in the place of those with their ids; `at`: how far from the back a new one goes (default the front). */
  Schema.Struct({ do: Schema.Literal("put"), items: Schema.Array(WhiteboardItem), at: Schema.optionalKey(Schema.Number) }),
  /** Changes these fields and no other, so two hands on one item both count; nothing for one that is gone. */
  Schema.Struct({ do: Schema.Literal("set"), id: Schema.String, fields: Fields }),
  Schema.Struct({ do: Schema.Literal("remove"), ids: Schema.Array(Schema.String) }),
  Schema.Struct({ do: Schema.Literal("order"), ids: Schema.Array(Schema.String), to: Schema.Literals(["front", "back"]) }),
]);
export type WhiteboardEdit = typeof WhiteboardEdit.Type;

export const WHITEBOARD_SIZES: Readonly<Record<WhiteboardType, readonly [w: number, h: number]>> = {
  note: [180, 140],
  box: [180, 80],
  ellipse: [160, 100],
  diamond: [160, 110],
  text: [240, 32],
  frame: [640, 420],
  line: [160, 0],
  arrow: [160, 0],
  pen: [0, 0],
};
const MIN_SIZE = 8;
export const isWhiteboardLine = (item: { readonly type: WhiteboardType }): boolean => item.type === "line" || item.type === "arrow";

const inReach = (n: number): number => round(Math.max(-REACH, Math.min(REACH, n)));
/** An item as it is stored: whole, in reach, with only the fields its type has. */
const clean = (item: WhiteboardItem): WhiteboardItem => {
  const line = isWhiteboardLine(item);
  const size = (n: number): number => inReach(line ? n : Math.max(item.type === "pen" ? 0 : MIN_SIZE, n));
  const text = item.text === undefined ? "" : Array.from(item.text).slice(0, WHITEBOARD_TEXT_MAX).join("");
  if (item.type === "pen" && (item.points === undefined || item.points.length < 4 || item.points.length % 2 !== 0)) throw new EditRefused("A pen needs points: x, y, x, y, … at least two of them.");
  return {
    id: item.id,
    type: item.type,
    x: inReach(item.x),
    y: inReach(item.y),
    w: size(item.w),
    h: size(item.h),
    ...(text === "" ? {} : { text }),
    ...(item.color === undefined || item.color === "plain" ? {} : { color: item.color }),
    ...(item.type === "pen" ? { points: item.points!.slice(0, WHITEBOARD_POINTS_MAX).map(inReach) } : {}),
    ...(line && item.from !== undefined ? { from: item.from } : {}),
    ...(line && item.to !== undefined ? { to: item.to } : {}),
  };
};

const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** The board after the edits, all of them or (thrown `EditRefused`) none. */
export const applyWhiteboardEdits = (board: Whiteboard, edits: ReadonlyArray<WhiteboardEdit>): Whiteboard => {
  let items = [...board.items];
  for (const e of edits) {
    if (e.do === "put") {
      const at = new Map(items.map((i, n) => [i.id, n] as const));
      const added: WhiteboardItem[] = [];
      for (const raw of e.items) {
        if (!ID.test(raw.id)) throw new EditRefused(`"${raw.id}" is not an id: use letters, digits, - and _.`);
        const item = clean(raw);
        const n = at.get(item.id);
        if (n === undefined) {
          at.set(item.id, -1 - added.length);
          added.push(item);
        } else if (n < 0) added[-1 - n] = item;
        else items[n] = item;
      }
      items.splice(e.at === undefined ? items.length : Math.max(0, Math.min(items.length, Math.trunc(e.at))), 0, ...added);
    } else if (e.do === "set") {
      items = items.map((i) => (i.id === e.id ? clean(Object.fromEntries(Object.entries({ ...i, ...e.fields }).filter(([, v]) => v !== null)) as unknown as WhiteboardItem) : i));
    } else if (e.do === "remove") {
      const gone = new Set(e.ids);
      // A line to something that goes stays where it was drawn.
      const byId = new Map(items.map((i) => [i.id, i] as const));
      items = items
        .filter((i) => !gone.has(i.id))
        .map((i) => ((i.from !== undefined && gone.has(i.from)) || (i.to !== undefined && gone.has(i.to)) ? freed(i, byId, gone) : i));
    } else {
      const moved = new Set(e.ids);
      const some = items.filter((i) => moved.has(i.id));
      const rest = items.filter((i) => !moved.has(i.id));
      items = e.to === "front" ? [...rest, ...some] : [...some, ...rest];
    }
  }
  if (items.length > WHITEBOARD_MAX_ITEMS) throw new EditRefused(`A whiteboard holds at most ${WHITEBOARD_MAX_ITEMS} items.`);
  return { items };
};

const freed = (line: WhiteboardItem, byId: ReadonlyMap<string, WhiteboardItem>, gone: ReadonlySet<string>): WhiteboardItem => {
  const [x1, y1, x2, y2] = lineEnds(line, byId);
  const { from, to, ...rest } = line;
  return { ...rest, x: round(x1), y: round(y1), w: round(x2 - x1), h: round(y2 - y1), ...(from === undefined || gone.has(from) ? {} : { from }), ...(to === undefined || gone.has(to) ? {} : { to }) };
};

const changedFields = (was: WhiteboardItem, is: WhiteboardItem): typeof Fields.Type | null => {
  const out = Object.fromEntries(FIELDS.filter((k) => was[k] !== is[k] && JSON.stringify(was[k]) !== JSON.stringify(is[k])).map((k) => [k, is[k] ?? null]));
  return Object.keys(out).length === 0 ? null : (out as typeof Fields.Type);
};
/** The smallest edits that make `to` of `from`: what the owner did, and what undoes it. */
export const whiteboardDiff = (from: Whiteboard, to: Whiteboard): WhiteboardEdit[] => {
  const was = new Map(from.items.map((i) => [i.id, i] as const));
  const is = new Map(to.items.map((i) => [i.id, i] as const));
  const edits: WhiteboardEdit[] = [];
  const gone = from.items.filter((i) => !is.has(i.id)).map((i) => i.id);
  if (gone.length > 0) edits.push({ do: "remove", ids: gone });
  // New ones first, each run of them at its place: a line may join one.
  for (let at = 0; at < to.items.length; at++) {
    const start = at;
    while (at < to.items.length && !was.has(to.items[at]!.id)) at++;
    if (at > start) edits.push({ do: "put", items: to.items.slice(start, at), at: start });
  }
  for (const i of to.items) {
    const old = was.get(i.id);
    const fields = old === undefined ? null : changedFields(old, i);
    if (fields !== null) edits.push({ do: "set", id: i.id, fields });
  }
  const order = (b: Whiteboard, ids: ReadonlyMap<string, unknown>): string => b.items.filter((i) => ids.has(i.id)).map((i) => i.id).join(" ");
  if (order(from, is) !== order(to, was)) edits.push(...reordered(to));
  return edits;
};
/** `order` keeps the items' own order, so a whole order is set one by one. */
const reordered = (board: Whiteboard): WhiteboardEdit[] => board.items.map((i) => ({ do: "order", ids: [i.id], to: "front" }));

export const parseWhiteboard = (text: string): Whiteboard => {
  if (text === "") return EMPTY_WHITEBOARD;
  const board = Schema.decodeUnknownOption(Schema.fromJsonString(Whiteboard))(text);
  if (board._tag === "None") throw new EditRefused("whiteboard.json could not be read.");
  return board.value;
};
export const whiteboardText = (board: Whiteboard): string => `${JSON.stringify(board, null, 1)}\n`;
export const newWhiteboardId = (board: Whiteboard, type: WhiteboardType): string => freshId(type, new Set(board.items.map((i) => i.id)));

// ------------------------------------------------------------ how it looks

/** A line's two ends: on the edge of what it joins, towards the other end. */
export const lineEnds = (line: WhiteboardItem, byId: ReadonlyMap<string, WhiteboardItem>): readonly [number, number, number, number] => {
  const from = line.from === undefined ? undefined : byId.get(line.from);
  const to = line.to === undefined ? undefined : byId.get(line.to);
  const middle = (i: WhiteboardItem) => [i.x + i.w / 2, i.y + i.h / 2] as const;
  const a = from === undefined ? ([line.x, line.y] as const) : middle(from);
  const b = to === undefined ? ([line.x + line.w, line.y + line.h] as const) : middle(to);
  const start = from === undefined ? a : edgeOf(from, b);
  const end = to === undefined ? b : edgeOf(to, a);
  return [start[0], start[1], end[0], end[1]];
};
/** Lines that run beside another between the same two items, the other way: drawn a little to the side. */
export const twinLines = (board: Whiteboard): ReadonlySet<string> => {
  const pairs = new Set(board.items.map((i) => (i.from === undefined || i.to === undefined ? "" : `${i.from} ${i.to}`)));
  return new Set(board.items.filter((i) => i.from !== undefined && i.to !== undefined && pairs.has(`${i.to} ${i.from}`)).map((i) => i.id));
};
const TWIN = 11;
const GAP = 4;
const edgeOf = (i: WhiteboardItem, towards: readonly [number, number]): readonly [number, number] => {
  const cx = i.x + i.w / 2;
  const cy = i.y + i.h / 2;
  const dx = towards[0] - cx;
  const dy = towards[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const rx = i.w / 2 + GAP;
  const ry = i.h / 2 + GAP;
  const k = i.type === "ellipse" ? 1 / Math.hypot(dx / rx, dy / ry) : i.type === "diamond" ? 1 / (Math.abs(dx) / rx + Math.abs(dy) / ry) : Math.min(rx / Math.abs(dx || 1e-9), ry / Math.abs(dy || 1e-9));
  return k >= 1 ? [cx, cy] : [cx + dx * k, cy + dy * k];
};

/** The box an item takes; a line's and a pen's too. */
export const itemBox = (item: WhiteboardItem, byId: ReadonlyMap<string, WhiteboardItem>): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } => {
  if (!isWhiteboardLine(item)) return { x: item.x, y: item.y, width: item.w, height: item.h };
  const [x1, y1, x2, y2] = lineEnds(item, byId);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
};

/** A colour's paper, its edge and lines, and its words; plain is drawn in the page's own ink. */
export const WHITEBOARD_INK: Readonly<Record<Exclude<WhiteboardColor, "plain">, { readonly fill: string; readonly line: string; readonly ink: string }>> = {
  gray: { fill: "#e4e6e8", line: "#8a9199", ink: "#1b1e21" },
  red: { fill: "#fdd3cf", line: "#e5544a", ink: "#3f100c" },
  orange: { fill: "#fedcb8", line: "#e8842c", ink: "#3f2006" },
  yellow: { fill: "#fdeb9f", line: "#d1a410", ink: "#372a02" },
  green: { fill: "#c9ecc9", line: "#46a35b", ink: "#0f2f18" },
  blue: { fill: "#cbe0fd", line: "#3f86e8", ink: "#0b2347" },
  purple: { fill: "#e1d6fc", line: "#8a66e4", ink: "#25124f" },
  pink: { fill: "#fbd3e6", line: "#db5a98", ink: "#430f2a" },
};
const INK = "currentColor";

export interface DrawnItem {
  /** An SVG path in board pixels. */
  readonly d: string;
  /** `none`: only its line. */
  readonly fill: string;
  readonly stroke: string;
  readonly width: number;
  readonly dashed: boolean;
  readonly words: { readonly text: string; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly color: string; readonly size: number; readonly place: "middle" | "top" | "label" } | null;
}
const LABEL = { w: 160, h: 24 } as const;

export const drawnItem = (item: WhiteboardItem, byId: ReadonlyMap<string, WhiteboardItem>, twin = false): DrawnItem => {
  const { x, y, w, h, type } = item;
  const own = item.color === undefined || item.color === "plain" ? null : WHITEBOARD_INK[item.color];
  const text = item.text ?? "";
  const words = (place: "middle" | "top" | "label", color: string, size = 14, inset = 10) => (text === "" ? null : { text, x: x + inset, y: y + inset, w: Math.max(1, w - 2 * inset), h: Math.max(1, h - 2 * inset), color, size, place });
  const base = { fill: own?.fill ?? "none", stroke: own?.line ?? INK, width: 1.5, dashed: false };
  const rect = (r: number): string => {
    const c = Math.min(r, w / 2, h / 2);
    return `M${x + c} ${y}H${x + w - c}A${c} ${c} 0 0 1 ${x + w} ${y + c}V${y + h - c}A${c} ${c} 0 0 1 ${x + w - c} ${y + h}H${x + c}A${c} ${c} 0 0 1 ${x} ${y + h - c}V${y + c}A${c} ${c} 0 0 1 ${x + c} ${y}Z`;
  };
  const ink = own?.ink ?? INK;
  switch (type) {
    case "note": {
      const paper = own ?? WHITEBOARD_INK.yellow;
      return { ...base, d: rect(4), fill: paper.fill, stroke: "none", words: words("top", paper.ink, 15, 14) };
    }
    case "box":
      return { ...base, d: rect(10), words: words("middle", ink) };
    case "ellipse":
      return { ...base, d: `M${x} ${y + h / 2}A${w / 2} ${h / 2} 0 1 1 ${x + w} ${y + h / 2}A${w / 2} ${h / 2} 0 1 1 ${x} ${y + h / 2}Z`, words: words("middle", ink, 14, Math.min(w, h) * 0.15) };
    case "diamond":
      return { ...base, d: `M${x + w / 2} ${y}L${x + w} ${y + h / 2}L${x + w / 2} ${y + h}L${x} ${y + h / 2}Z`, words: words("middle", ink, 13, Math.min(w, h) * 0.2) };
    case "text":
      return { ...base, d: "", fill: "none", stroke: "none", words: text === "" ? null : { text, x, y, w, h, color: own?.line ?? INK, size: Math.max(10, Math.min(96, h * 0.62 > 20 && !text.includes("\n") ? h * 0.62 : 16)), place: "top" } };
    case "frame":
      return { ...base, d: rect(6), fill: "none", dashed: true, words: text === "" ? null : { text, x, y: y - LABEL.h, w, h: LABEL.h, color: own?.line ?? INK, size: 13, place: "top" } };
    case "pen": {
      const p = item.points ?? [];
      let d = "";
      for (let i = 0; i + 1 < p.length; i += 2) d += `${i === 0 ? "M" : "L"}${round(x + p[i]!)} ${round(y + p[i + 1]!)}`;
      return { ...base, d, fill: "none", width: 2.5, words: null };
    }
    case "line":
    case "arrow": {
      const ends = lineEnds(item, byId);
      const long = twin ? Math.hypot(ends[2] - ends[0], ends[3] - ends[1]) || 1 : 1;
      const aside = twin ? [(-(ends[3] - ends[1]) / long) * TWIN, ((ends[2] - ends[0]) / long) * TWIN] as const : ([0, 0] as const);
      const [x1, y1, x2, y2] = [ends[0] + aside[0], ends[1] + aside[1], ends[2] + aside[0], ends[3] + aside[1]] as const;
      let d = `M${round(x1)} ${round(y1)}L${round(x2)} ${round(y2)}`;
      if (type === "arrow" && (x1 !== x2 || y1 !== y2)) {
        const a = Math.atan2(y2 - y1, x2 - x1);
        for (const turn of [0.45, -0.45]) d += `M${round(x2)} ${round(y2)}L${round(x2 - 11 * Math.cos(a + turn))} ${round(y2 - 11 * Math.sin(a + turn))}`;
      }
      return { ...base, d, fill: "none", words: text === "" ? null : { text, x: (x1 + x2 - LABEL.w) / 2, y: (y1 + y2 - LABEL.h) / 2, w: LABEL.w, h: LABEL.h, color: own?.line ?? INK, size: 12, place: "label" } };
    }
  }
};

const PAGE_MARGIN = 40;
const escaped = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** The board as one page of its own: what a share, a preview and a browser show. */
export const whiteboardPage = (board: Whiteboard, title: string): string => {
  const byId = new Map(board.items.map((i) => [i.id, i] as const));
  const boxes = board.items.map((i) => itemBox(i, byId));
  const x = Math.min(0, ...boxes.map((b) => b.x)) - PAGE_MARGIN;
  const y = Math.min(0, ...boxes.map((b) => b.y)) - PAGE_MARGIN;
  const w = Math.max(400, ...boxes.map((b) => b.x + b.width)) - x + PAGE_MARGIN;
  const h = Math.max(300, ...boxes.map((b) => b.y + b.height)) - y + PAGE_MARGIN;
  const twins = twinLines(board);
  const drawn = board.items
    .map((i) => {
      const s = drawnItem(i, byId, twins.has(i.id));
      const path = s.d === "" ? "" : `<path d="${s.d}" fill="${s.fill}" stroke="${s.stroke}" stroke-width="${s.width}" stroke-linecap="round" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="6 5"' : ""}/>`;
      const t = s.words;
      return path + (t === null ? "" : `<foreignObject x="${round(t.x)}" y="${round(t.y)}" width="${round(t.w)}" height="${round(t.h)}"><div xmlns="http://www.w3.org/1999/xhtml" class="${t.place}" style="color:${t.color};font-size:${round(t.size)}px"><span>${escaped(t.text)}</span></div></foreignObject>`);
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escaped(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:flex;background:light-dark(#fafafa,#141414);color:light-dark(#1b1e21,#e8e8e8);font:14px/1.35 system-ui,sans-serif}svg{margin:auto;max-width:100%;max-height:100vh}foreignObject{overflow:visible}foreignObject div{height:100%;display:flex;white-space:pre-wrap;overflow-wrap:anywhere}.middle,.label{align-items:center;justify-content:center;text-align:center}.label span{background:light-dark(#fafafa,#141414);padding:1px 5px;border-radius:4px}</style></head>
<body><svg viewBox="${round(x)} ${round(y)} ${round(w)} ${round(h)}" width="${round(w)}" height="${round(h)}" role="img" aria-label="${escaped(title)}">
${drawn}
</svg></body></html>
`;
};

// ------------------------------------------------------------ diagrams from text

export interface DiagramInput {
  readonly lines: string;
  readonly direction: "right" | "down";
  readonly x: number;
  readonly y: number;
}
const COLUMN_GAP = 90;
const ROW_GAP = 40;
const EDGE = /^(.+?)\s*(->|--)\s*([^:]+?)\s*(?::\s*(.+))?$/;
const NODE = /^(.*?)\s*(?:\{\s*([a-z]+)?\s*,?\s*([a-z]+)?\s*\})?$/;

/**
 * Boxes and arrows from lines such as `Cart -> Payment: pays` (an arrow), `A -- B` (a line) and
 * `Paid? {diamond, green}` (a shape and a colour), laid out in layers so that arrows run one way.
 */
export const diagramItems = (board: Whiteboard, input: DiagramInput): WhiteboardItem[] => {
  const nodes = new Map<string, { readonly id: string; text: string; type: WhiteboardType; color: WhiteboardColor; w: number; h: number }>();
  const taken = new Set(board.items.map((i) => i.id));
  const links: { readonly from: string; readonly to: string; readonly type: WhiteboardType; readonly text: string }[] = [];
  const node = (raw: string): string => {
    const m = NODE.exec(raw.trim())!;
    const text = m[1]!.trim();
    if (text === "") throw new EditRefused(`"${raw}" names nothing.`);
    const key = text.toLowerCase();
    let n = nodes.get(key);
    if (n === undefined) {
      const id = freshId(text, taken);
      taken.add(id);
      n = { id, text, type: "box", color: "plain", w: 0, h: 0 };
      nodes.set(key, n);
    }
    for (const word of [m[2], m[3]]) {
      if (word === undefined) continue;
      if ((WHITEBOARD_SHAPES as ReadonlyArray<string>).includes(word)) n.type = word as WhiteboardType;
      else if ((WHITEBOARD_COLORS as ReadonlyArray<string>).includes(word)) n.color = word as WhiteboardColor;
      else throw new EditRefused(`"${word}" is neither a shape (${WHITEBOARD_SHAPES.join(", ")}) nor a colour (${WHITEBOARD_COLORS.join(", ")}).`);
    }
    return key;
  };
  for (const line of input.lines.split("\n").map((l) => l.trim())) {
    if (line === "") continue;
    const e = EDGE.exec(line);
    if (e === null) node(line);
    else links.push({ from: node(e[1]!), to: node(e[3]!), type: e[2] === "->" ? "arrow" : "line", text: e[4] ?? "" });
  }
  if (nodes.size === 0) throw new EditRefused("lines is empty: write one step or link a line, such as Cart -> Payment.");
  for (const n of nodes.values()) {
    const [w, h] = WHITEBOARD_SIZES[n.type];
    const long = Math.max(...n.text.split(/\s+/).map((s) => s.length)) * 9 + 40;
    n.w = Math.max(w, Math.min(320, long));
    n.h = h + Math.max(0, Math.ceil((n.text.length * 8) / (n.w - 24)) - 2) * 20;
  }
  // Layers: each step after all that lead to it; a link that closes a circle does not count.
  const layer = new Map<string, number>();
  const open = new Set<string>();
  const back = new Set<object>();
  const visit = (key: string): void => {
    open.add(key);
    for (const l of links) {
      if (l.from !== key || l.to === key) continue;
      if (open.has(l.to)) back.add(l);
      else if (!layer.has(l.to)) visit(l.to);
    }
    open.delete(key);
    layer.set(key, 0);
  };
  for (const key of nodes.keys()) if (!layer.has(key)) visit(key);
  const forward = links.filter((l) => !back.has(l) && l.from !== l.to);
  for (let changed = true, turns = 0; changed && turns <= nodes.size; turns++) {
    changed = false;
    for (const l of forward) {
      if (layer.get(l.to)! >= layer.get(l.from)! + 1) continue;
      layer.set(l.to, layer.get(l.from)! + 1);
      changed = true;
    }
  }
  const rows: string[][] = [];
  for (const [key, n] of layer) (rows[n] ??= []).push(key);
  const order = [...nodes.keys()];
  for (const row of rows) row.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  // Each step beside the middle of those that lead to it, a few times over, so fewer lines cross.
  const placeIn = (row: ReadonlyArray<string>, key: string): number => row.indexOf(key) - (row.length - 1) / 2;
  for (let pass = 0; pass < 4; pass++) {
    for (let n = 1; n < rows.length; n++) {
      const weight = new Map(
        rows[n]!.map((key) => {
          const near = forward.filter((l) => l.to === key).map((l) => placeIn(rows[layer.get(l.from)!]!, l.from));
          return [key, near.length === 0 ? placeIn(rows[n]!, key) : near.reduce((a, b) => a + b, 0) / near.length] as const;
        }),
      );
      rows[n]!.sort((a, b) => weight.get(a)! - weight.get(b)!);
    }
  }
  const right = input.direction === "right";
  const along = (key: string): number => (right ? nodes.get(key)!.w : nodes.get(key)!.h);
  const across = (key: string): number => (right ? nodes.get(key)!.h : nodes.get(key)!.w);
  const spans = rows.map((row) => row.reduce((sum, key) => sum + across(key) + ROW_GAP, -ROW_GAP));
  const widest = Math.max(...spans);
  const items: WhiteboardItem[] = [];
  let at = 0;
  rows.forEach((row, n) => {
    const depth = Math.max(...row.map(along));
    let side = (widest - spans[n]!) / 2;
    for (const key of row) {
      const s = nodes.get(key)!;
      const a = at + (depth - along(key)) / 2;
      items.push(clean({ id: s.id, type: s.type, x: input.x + (right ? a : side), y: input.y + (right ? side : a), w: s.w, h: s.h, text: s.text, color: s.color }));
      side += across(key) + ROW_GAP;
    }
    at += depth + COLUMN_GAP;
  });
  const lines = links.map((l): WhiteboardItem => {
    const id = freshId(l.type, taken);
    taken.add(id);
    return clean({ id, type: l.type, x: 0, y: 0, w: 0, h: 0, text: l.text, from: nodes.get(l.from)!.id, to: nodes.get(l.to)!.id });
  });
  return [...lines, ...items];
};

/** Room for something new: under what is there. */
export const freePlace = (board: Whiteboard): { readonly x: number; readonly y: number } => {
  if (board.items.length === 0) return { x: 0, y: 0 };
  const byId = new Map(board.items.map((i) => [i.id, i] as const));
  const boxes = board.items.map((i) => itemBox(i, byId));
  return { x: round(Math.min(...boxes.map((b) => b.x))), y: round(Math.max(...boxes.map((b) => b.y + b.height)) + 80) };
};
