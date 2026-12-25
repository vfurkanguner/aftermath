import {
  applyWhiteboardEdits,
  type Artifact,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  type ArtifactFailed,
  artifactMarker,
  diagramItems,
  EditRefused,
  freePlace,
  isWhiteboardLine,
  itemBox,
  newWhiteboardId,
  parseWhiteboard,
  type TurnTool,
  type Whiteboard,
  WHITEBOARD_COLORS,
  WHITEBOARD_SHAPES,
  WHITEBOARD_SIZES,
  WHITEBOARD_TYPES,
  type WhiteboardColor,
  whiteboardPage,
  whiteboardText,
  type WhiteboardEdit,
  type WhiteboardItem,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { ArtifactsShape, DocChange } from "./service.js";
import { decimalsOf, namesOf, NOTE_PARAM, ok, refused, textOf } from "./tool-input.js";

/*
 * The agents' whiteboard tools: start a board, read it, put items on it or change them, draw a
 * diagram from lines of text, reorder and remove. The owner works on the same board by hand.
 */

/** Edits made of the board as it stands, stored with the page that shows it. */
export const whiteboardChange =
  (make: (board: Whiteboard) => ReadonlyArray<WhiteboardEdit>): DocChange =>
  (text, title) => {
    const now = parseWhiteboard(text);
    const board = applyWhiteboardEdits(now, make(now));
    return { text: whiteboardText(board), page: whiteboardPage(board, title) };
  };

const FIELDS = ["x", "y", "w", "h"] as const;
const isOne = <T extends string>(all: ReadonlyArray<T>, v: unknown): v is T => (all as ReadonlyArray<unknown>).includes(v);
const numberIn = (raw: Readonly<Record<string, unknown>>, key: string): number | undefined => {
  const v = raw[key];
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new EditRefused(`${key} must be a number, not ${JSON.stringify(v)}.`);
  return n;
};

/** The items as an agent writes them: a list, one object, or the JSON of either. */
const listOf = (given: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> => {
  let v = given;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      throw new EditRefused('items must be a JSON list, such as [{"type":"note","text":"Ship Friday"}].');
    }
  }
  const list: ReadonlyArray<unknown> = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.some((i) => typeof i !== "object" || i === null || Array.isArray(i))) throw new EditRefused("items must be a JSON list of objects, with at least one.");
  return list as ReadonlyArray<Readonly<Record<string, unknown>>>;
};

/** Whole items of an agent's: an id there is keeps what it leaves out; a new one without a place goes under the rest, side by side. */
export const itemsFrom = (board: Whiteboard, given: unknown): WhiteboardItem[] => {
  const now = new Map(board.items.map((i) => [i.id, i] as const));
  const free = freePlace(board);
  let x = free.x;
  const out: WhiteboardItem[] = [];
  const names = new Set(now.keys());
  const list = listOf(given);
  for (const raw of list) if (typeof raw["id"] === "string") names.add(raw["id"]);
  for (const raw of list) {
    const old = typeof raw["id"] === "string" ? now.get(raw["id"]) : undefined;
    const type: unknown = raw["type"] ?? old?.type ?? "note";
    if (!isOne(WHITEBOARD_TYPES, type)) throw new EditRefused(`"${String(type)}" is not a type. Types: ${WHITEBOARD_TYPES.join(", ")}.`);
    const color: unknown = raw["color"] ?? old?.color;
    if (color !== undefined && !isOne(WHITEBOARD_COLORS, color)) throw new EditRefused(`"${String(color)}" is not a colour. Colours: ${WHITEBOARD_COLORS.join(", ")}.`);
    for (const end of ["from", "to"] as const) {
      const at = raw[end];
      if (at !== undefined && at !== null && at !== "" && !names.has(String(at))) throw new EditRefused(`${end}: there is no item "${String(at)}" on the board.`);
    }
    const [w, h] = WHITEBOARD_SIZES[type];
    const place = Object.fromEntries(FIELDS.map((k) => [k, numberIn(raw, k)])) as Record<(typeof FIELDS)[number], number | undefined>;
    const points = raw["points"] === undefined ? old?.points : Array.isArray(raw["points"]) ? raw["points"].flat().map(Number) : [];
    const id = typeof raw["id"] === "string" && raw["id"] !== "" ? raw["id"] : newWhiteboardId({ items: [...board.items, ...out] }, type);
    const text = raw["text"] === undefined ? old?.text : String(raw["text"] ?? "");
    const line = isWhiteboardLine({ type });
    const end = (key: "from" | "to"): string | undefined => (raw[key] === undefined ? old?.[key] : raw[key] === null || raw[key] === "" ? undefined : String(raw[key]));
    const from = end("from");
    const to = end("to");
    const item: WhiteboardItem = {
      id,
      type,
      x: place.x ?? old?.x ?? (line ? 0 : x),
      y: place.y ?? old?.y ?? (line ? 0 : free.y),
      w: place.w ?? old?.w ?? w,
      h: place.h ?? old?.h ?? h,
      ...(text === undefined ? {} : { text }),
      ...(color === undefined ? {} : { color: color as WhiteboardColor }),
      ...(points === undefined ? {} : { points }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    };
    if (old === undefined && place.x === undefined && !line) x += item.w + 24;
    names.add(id);
    out.push(item);
  }
  return out;
};

const quoted = (text: string | undefined): string => (text === undefined ? "" : ` ${JSON.stringify(text)}`);
/** The board in lines an agent reads: every item, with what holds what. */
export const describeBoard = (board: Whiteboard): string => {
  const byId = new Map(board.items.map((i) => [i.id, i] as const));
  const frames = board.items.filter((i) => i.type === "frame");
  return board.items
    .map((i) => {
      const color = i.color === undefined ? "" : `, ${i.color}`;
      if (isWhiteboardLine(i) && (i.from !== undefined || i.to !== undefined)) return `${i.id}: ${i.type}${quoted(i.text)} from ${i.from ?? "a point"} to ${i.to ?? "a point"}${color}`;
      const b = itemBox(i, byId);
      const inside = i.type === "frame" ? undefined : frames.find((f) => b.x >= f.x && b.y >= f.y && b.x + b.width <= f.x + f.w && b.y + b.height <= f.y + f.h);
      return `${i.id}: ${i.type}${quoted(i.text)} at ${Math.round(b.x)},${Math.round(b.y)}, ${Math.round(b.width)}x${Math.round(b.height)}${color}${inside === undefined ? "" : `, in ${inside.id}`}`;
    })
    .join("\n");
};

const COPY = {
  notFound: "There is no whiteboard with that id in this project. artifact_list lists them.",
  empty: "The whiteboard is empty.",
  changed: (a: Artifact, opened: boolean, done: string) => `${opened ? artifactMarker({ id: a.id, version: a.version }) : artifactChangedMarker(a.id)} ${done} Whiteboard "${a.title}" (id ${a.id}), version ${a.version}.`,
} as const;

const TYPES = `note (paper with words), box, ellipse, diamond, text (words alone; its height sets their size), frame (a named area around others), line, arrow, pen (points: x, y, x, y, … from its x, y)`;

export const whiteboardTools = (artifacts: Pick<ArtifactsShape, "doc" | "docText">, turn: { readonly threadId: string; readonly turnId: string; readonly projectId: string }): ReadonlyArray<TurnTool> => {
  const change = (id: string | undefined, input: Readonly<Record<string, unknown>>, make: (board: Whiteboard) => { readonly edits: ReadonlyArray<WhiteboardEdit>; readonly done: string }) => {
    let done = "";
    const title = textOf(input, "title");
    const note = textOf(input, "note");
    return artifacts
      .doc({
        ...turn,
        kind: "whiteboard",
        ...(id === undefined ? {} : { artifactId: id }),
        ...(title === undefined ? {} : { title }),
        ...(note === undefined ? {} : { note }),
        apply: whiteboardChange((board) => {
          const made = make(board);
          done = made.done;
          return made.edits;
        }),
      })
      .pipe(
        Effect.map((r) => ok(COPY.changed(r.artifact, r.opened, done))),
        Effect.catch((e) => Effect.succeed(refused(e.message))),
      );
  };
  const boardOf = (input: Readonly<Record<string, unknown>>): string => textOf(input, "whiteboard")?.trim() ?? "";
  const put = (board: Whiteboard, given: unknown) => {
    const items = itemsFrom(board, given);
    return { edits: [{ do: "put", items } as const], done: `Put ${items.map((i) => i.id).join(", ")}.` };
  };
  const diagram = (board: Whiteboard, input: Readonly<Record<string, unknown>>) => {
    const free = freePlace(board);
    const at = decimalsOf(input, ["x", "y"]);
    if (Number.isNaN(at.x) || Number.isNaN(at.y)) throw new EditRefused("x and y must be numbers.");
    const items = diagramItems(board, { lines: textOf(input, "diagram") ?? "", direction: input["direction"] === "down" ? "down" : "right", x: at.x ?? free.x, y: at.y ?? free.y });
    return { edits: [{ do: "put", items } as const], done: `Drew ${items.filter((i) => !isWhiteboardLine(i)).map((i) => i.id).join(", ")}.` };
  };
  const BOARD = { name: "whiteboard", description: "The whiteboard's id.", required: true } as const;
  const ITEMS = `A JSON list of items: {"id","type","x","y","w","h","text","color","from","to","points"}. type: ${TYPES}. color: ${WHITEBOARD_COLORS.join(", ")}. from and to join a line or arrow to other items by id, and it follows them. Without x and y an item goes under the rest.`;
  const DIAGRAM = `Steps and links, one per line: "Cart -> Payment: pays" draws an arrow, "A -- B" a line, "Paid? {diamond, green}" gives a step a shape (${WHITEBOARD_SHAPES.join(", ")}) and a colour. The same name is the same step.`;
  const DIRECTION = { name: "direction", description: "Which way the diagram runs (default right).", required: false, values: ["right", "down"] } as const;
  return [
    {
      name: "whiteboard_create",
      description:
        "Start a whiteboard the owner sees in Aftermath's side panel and draws on with you: a flow, an architecture, a plan, notes to sort. Give items, a diagram, both or neither. For a flow or an architecture use diagram: it lays the steps out for you.",
      params: [
        { name: "title", description: `Its name, at most ${ARTIFACT_TITLE_MAX} characters.`, required: true },
        { name: "diagram", description: DIAGRAM, required: false },
        DIRECTION,
        { name: "items", description: ITEMS, required: false },
      ],
      call: (input) =>
        change(undefined, input, (board) => {
          const edits: WhiteboardEdit[] = [];
          const said: string[] = ["Started."];
          let now = board;
          const add = (made: { readonly edits: ReadonlyArray<WhiteboardEdit>; readonly done: string }): void => {
            edits.push(...made.edits);
            said.push(made.done);
            now = applyWhiteboardEdits(now, made.edits);
          };
          if (textOf(input, "diagram") !== undefined) add(diagram(now, input));
          const items = input["items"];
          if (items !== undefined && items !== null && items !== "") add(put(now, items));
          return { edits, done: said.join(" ") };
        }),
    },
    {
      name: "whiteboard_read",
      description: "Read a whiteboard: every item with its id, words, place, size and colour, and what each line joins. The owner changes it by hand: read it before you change it.",
      params: [BOARD, { name: "version", description: "The version to read (default the newest).", required: false }],
      call: (input) => {
        const version = Number(input["version"] ?? "");
        return artifacts.docText(boardOf(input), "whiteboard", Number.isInteger(version) && version > 0 ? version : undefined, turn.projectId).pipe(
          Effect.map((d) => {
            const board = parseWhiteboard(d.text);
            return ok(`"${d.artifact.title}", version ${d.version}, ${board.items.length} items, back to front.\n\n${board.items.length === 0 ? COPY.empty : describeBoard(board)}`);
          }),
          Effect.catch((e: ArtifactFailed) => Effect.succeed(refused(e.reason === "not-found" ? COPY.notFound : "Aftermath could not read the whiteboard; try again."))),
        );
      },
    },
    {
      name: "whiteboard_put",
      description: "Put items on a whiteboard, or change ones that are there: an item with an id that exists keeps every field you leave out. The changes of one turn are one version.",
      params: [BOARD, { name: "items", description: ITEMS, required: true }, NOTE_PARAM],
      call: (input) => change(boardOf(input), input, (board) => put(board, input["items"])),
    },
    {
      name: "whiteboard_diagram",
      description: "Draw a diagram on a whiteboard from lines of text, laid out so its arrows run one way.",
      params: [
        BOARD,
        { name: "diagram", description: DIAGRAM, required: true },
        DIRECTION,
        { name: "x", description: "Its left edge (default under what is there).", required: false },
        { name: "y", description: "Its top edge.", required: false },
        NOTE_PARAM,
      ],
      call: (input) => change(boardOf(input), input, (board) => diagram(board, input)),
    },
    {
      name: "whiteboard_remove",
      description: "Take items off a whiteboard. Lines that joined them stay where they were.",
      params: [BOARD, { name: "ids", description: "The items' ids, one per line.", required: true }, NOTE_PARAM],
      call: (input) => change(boardOf(input), input, (board) => ({ edits: [{ do: "remove", ids: idsOf(board, input["ids"]) }], done: "Removed them." })),
    },
    {
      name: "whiteboard_order",
      description: "Bring items to the front of a whiteboard, or send them behind the others.",
      params: [BOARD, { name: "ids", description: "The items' ids, one per line.", required: true }, { name: "to", description: "Where to.", required: true, values: ["front", "back"] }, NOTE_PARAM],
      call: (input) => change(boardOf(input), input, (board) => ({ edits: [{ do: "order", ids: idsOf(board, input["ids"]), to: input["to"] === "back" ? "back" : "front" }], done: "Reordered them." })),
    },
  ];
};

/** Ids that are all on the board. */
const idsOf = (board: Whiteboard, given: unknown): string[] => {
  const ids = namesOf(given).flatMap((l) => l.split(",")).map((i) => i.trim()).filter((i) => i !== "");
  const there = new Set(board.items.map((i) => i.id));
  const gone = ids.filter((i) => !there.has(i));
  if (ids.length === 0) throw new EditRefused("ids is empty.");
  if (gone.length > 0) throw new EditRefused(`Not on the board: ${gone.join(", ")}. whiteboard_read lists its items.`);
  return ids;
};
