import {
  applyWhiteboardEdits,
  type Artifact,
  drawnItem,
  isWhiteboardLine,
  itemBox,
  lineEnds,
  twinLines,
  newWhiteboardId,
  Whiteboard,
  WHITEBOARD_COLORS,
  WHITEBOARD_EDITS_MAX,
  WHITEBOARD_INK,
  WHITEBOARD_SIZES,
  WHITEBOARD_TEXT_MAX,
  whiteboardDiff,
  type WhiteboardColor,
  type WhiteboardEdit,
  type WhiteboardItem,
} from "@aftermath/contracts";
import { Schema } from "effect";
import { type ClipboardEvent, type KeyboardEvent, memo, type PointerEvent, useMemo, useRef, useState } from "react";
import type { IconName } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { actualSize, type Box, boundsOf } from "./canvas-view";
import { TOOL_BAR, ToolButton, ToolDivider } from "./canvas-tools";
import { useCanvas } from "./design-canvas";
import { type DocIo, useDoc } from "./doc-edits";
import { DocFrame } from "./doc-frame";
import { type BoardAction, boardAction, boardKeyOf, BOARD_TOOLS, type BoardTool } from "./whiteboard-keys";
import { byIdOf, copied, type Corner, endMoved, itemAt, itemsIn, joinAt, movedItems, penItem, type Place, resized } from "./whiteboard-moves";

/*
 * A whiteboard in the side panel. The owner draws on it by hand and the agents with their tools,
 * both with the same edits. A drag shows on a copy and is stored when it ends.
 */

const IO: DocIo<Whiteboard, WhiteboardEdit> = {
  read: (id, version) => call((c) => c.GetWhiteboard({ id, version })),
  store: (id, edits) => call((c) => c.EditWhiteboard({ id, edits: [...edits] })),
  apply: applyWhiteboardEdits,
  diff: whiteboardDiff,
  max: WHITEBOARD_EDITS_MAX,
};
/** Something to fit while the board is empty. */
const EMPTY_VIEW: Box = { x: 0, y: 0, width: 800, height: 600 };
const CLICK_SLOP = 4;
const ICONS: Readonly<Record<BoardTool, IconName>> = { select: "cursor", hand: "ask", note: "shapeNote", box: "shapeBox", ellipse: "shapeEllipse", diamond: "shapeDiamond", text: "shapeText", arrow: "shapeArrow", line: "shapeLine", pen: "shapePen", frame: "shapeFrame" };
const NAMES: Readonly<Record<BoardTool, string>> = { select: "Select", hand: "Move the view", note: "Note", box: "Box", ellipse: "Ellipse", diamond: "Diamond", text: "Text", arrow: "Arrow", line: "Line", pen: "Pen", frame: "Frame" };
const CORNERS: Readonly<Record<Corner, string>> = { nw: "cursor-nwse-resize", ne: "cursor-nesw-resize", sw: "cursor-nesw-resize", se: "cursor-nwse-resize" };
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** What a copy puts on the clipboard. */
const CLIP = "aftermath-whiteboard:";

export function WhiteboardView({ artifact, version, old, attempt }: { artifact: Artifact; version: number; old: boolean; attempt: number }) {
  const { doc, failed, saving, edit, undo, redo } = useDoc(artifact, version, attempt, IO);
  return <DocFrame loaded={doc !== null} failed={failed}>{doc === null ? null : <BoardCanvas title={artifact.title} board={doc} old={old} saving={saving} edit={edit} undo={undo} redo={redo} />}</DocFrame>;
}

const Item = memo(function Item({ item, twin, ends }: { item: WhiteboardItem; twin: boolean; /** What a line joins, so it is drawn again as they move. */ ends: readonly (WhiteboardItem | undefined)[] }) {
  const s = drawnItem(item, new Map(ends.flatMap((e) => (e === undefined ? [] : [[e.id, e] as const]))), twin);
  return (
    <g data-testid="board-item" data-item={item.id} data-type={item.type}>
      {s.d === "" ? null : <path d={s.d} fill={s.fill} stroke={s.stroke} strokeWidth={s.width} strokeLinecap="round" strokeLinejoin="round" {...(s.dashed ? { strokeDasharray: "6 5" } : {})} />}
      {s.words === null ? null : (
        <foreignObject x={s.words.x} y={s.words.y} width={s.words.w} height={s.words.h} className="overflow-visible">
          <div className={cn("flex h-full leading-snug wrap-anywhere whitespace-pre-wrap", s.words.place !== "top" && "items-center justify-center text-center")} style={{ color: s.words.color, fontSize: s.words.size }}>
            <span className={cn(s.words.place === "label" && "rounded-sm bg-bg px-1")}>{s.words.text}</span>
          </div>
        </foreignObject>
      )}
    </g>
  );
}, (a, b) => a.item === b.item && a.twin === b.twin && a.ends.every((e, i) => e === b.ends[i]));

type Drag =
  | { readonly kind: "pan"; readonly from: Place }
  | { readonly kind: "move"; readonly from: Place; readonly copy: boolean }
  | { readonly kind: "resize"; readonly from: Place; readonly corner: Corner; readonly item: WhiteboardItem }
  | { readonly kind: "end"; readonly end: "from" | "to"; readonly item: WhiteboardItem }
  | { readonly kind: "mark"; readonly from: Place; readonly had: readonly string[] }
  | { readonly kind: "make"; readonly from: Place; readonly type: Exclude<BoardTool, "select" | "hand" | "pen"> }
  | { readonly kind: "pen"; readonly places: Place[] };

function BoardCanvas({ title, board, old, saving, edit, undo, redo }: { title: string; board: Whiteboard; old: boolean; saving: boolean; edit: (edits: readonly WhiteboardEdit[]) => void; undo: () => void; redo: () => void }) {
  const [tool, setTool] = useState<BoardTool>("select");
  const [taken, setTaken] = useState<readonly string[]>([]);
  /** What the drag at hand makes of the items; stored when it ends. */
  const [draft, setDraft] = useState<readonly WhiteboardItem[]>([]);
  const [mark, setMark] = useState<Box | null>(null);
  /** The item being written in; `fresh`: made for it, and gone if nothing is written. */
  const [writing, setWriting] = useState<{ readonly item: WhiteboardItem; readonly fresh: boolean } | null>(null);
  const [joining, setJoining] = useState<string | null>(null);
  const drag = useRef<{ readonly at: Place; moved: boolean; readonly what: Drag } | null>(null);
  const space = useRef(false);
  const root = useRef<HTMLDivElement | null>(null);

  const shown = useMemo((): Whiteboard => (draft.length === 0 ? board : applyWhiteboardEdits(board, [{ do: "put", items: draft }])), [board, draft]);
  const byId = useMemo(() => byIdOf(shown), [shown]);
  const twins = useMemo(() => twinLines(shown), [shown]);
  const boxes = useMemo(() => {
    const stored = byIdOf(board);
    return board.items.length === 0 ? [EMPTY_VIEW] : board.items.map((i) => itemBox(i, stored));
  }, [board]);
  const canvas = useCanvas(boxes, "");
  const { view } = canvas;
  const scale = view?.scale ?? 1;
  const selected = taken.flatMap((id) => byId.get(id) ?? []);
  const one = selected.length === 1 ? selected[0]! : null;

  /** Where the owner works stays where it is: the view no longer follows what is drawn. */
  const store = (edits: readonly WhiteboardEdit[]): void => {
    canvas.change((v) => v);
    edit(edits);
  };
  const placeOf = (e: { readonly clientX: number; readonly clientY: number }): Place => {
    const at = root.current!.getBoundingClientRect();
    return { x: (e.clientX - at.left - (view?.x ?? 0)) / scale, y: (e.clientY - at.top - (view?.y ?? 0)) / scale };
  };
  const middle = (): Place => (canvas.size === null || view === null ? { x: 0, y: 0 } : { x: (canvas.size.width / 2 - view.x) / scale, y: (canvas.size.height / 2 - view.y) / scale });

  const begin = (e: PointerEvent, what: Drag): void => {
    e.stopPropagation();
    root.current?.focus({ preventScroll: true });
    root.current?.setPointerCapture(e.pointerId);
    drag.current = { at: { x: e.clientX, y: e.clientY }, moved: false, what };
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (view === null || (e.button !== 0 && e.button !== 1)) return;
    const p = placeOf(e);
    if (e.button === 1 || tool === "hand" || space.current || old) return begin(e, { kind: "pan", from: { x: e.clientX, y: e.clientY } });
    if (tool === "pen") return begin(e, { kind: "pen", places: [p] });
    if (tool !== "select") return begin(e, { kind: "make", from: p, type: tool });
    const hit = itemAt(board, p, 6 / scale);
    if (hit === null) {
      if (!e.shiftKey) setTaken([]);
      return begin(e, { kind: "mark", from: p, had: e.shiftKey ? taken : [] });
    }
    if (e.shiftKey) setTaken((all) => (all.includes(hit.id) ? all.filter((id) => id !== hit.id) : [...all, hit.id]));
    else if (!taken.includes(hit.id)) setTaken([hit.id]);
    begin(e, { kind: "move", from: p, copy: e.altKey });
  };
  /** The items as the drag has them now. */
  const during = (what: Drag, p: Place): readonly WhiteboardItem[] => {
    if (what.kind === "move") {
      const dx = p.x - what.from.x;
      const dy = p.y - what.from.y;
      return what.copy ? copied(board, board.items.filter((i) => taken.includes(i.id)), dx, dy) : movedItems(board, new Set(taken), dx, dy);
    }
    if (what.kind === "resize") return [resized(what.item, what.corner, p.x - what.from.x, p.y - what.from.y)];
    if (what.kind === "end") return [endMoved(board, what.item, what.end, p)];
    if (what.kind === "pen") return what.places.length < 2 ? [] : [penItem(newWhiteboardId(board, "pen"), what.places, scale)];
    if (what.kind !== "make") return [];
    const id = newWhiteboardId(board, what.type);
    const { from } = what;
    if (what.type === "line" || what.type === "arrow") {
      const start = joinAt(board, from, id)?.id;
      return [endMoved(board, { id, type: what.type, x: from.x, y: from.y, w: 0, h: 0, ...(start === undefined ? {} : { from: start }) }, "to", p)];
    }
    return [{ id, type: what.type, x: Math.min(from.x, p.x), y: Math.min(from.y, p.y), w: Math.abs(p.x - from.x), h: Math.abs(p.y - from.y) }];
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (d === null) return;
    if (!d.moved && Math.hypot(e.clientX - d.at.x, e.clientY - d.at.y) < CLICK_SLOP) return;
    d.moved = true;
    const p = placeOf(e);
    const { what } = d;
    if (what.kind === "pan") {
      canvas.change((v) => ({ ...v, x: v.x + e.movementX, y: v.y + e.movementY }));
      return;
    }
    if (what.kind === "mark") {
      const box = { x: Math.min(what.from.x, p.x), y: Math.min(what.from.y, p.y), width: Math.abs(p.x - what.from.x), height: Math.abs(p.y - what.from.y) };
      setMark(box);
      setTaken([...new Set([...what.had, ...itemsIn(board, box)])]);
      return;
    }
    if (what.kind === "pen") what.places.push(p);
    const line = what.kind === "end" || (what.kind === "make" && (what.type === "line" || what.type === "arrow"));
    setJoining(line ? (joinAt(board, p, what.kind === "end" ? what.item.id : "")?.id ?? null) : null);
    setDraft(during(what, p));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    drag.current = null;
    setDraft([]);
    setMark(null);
    setJoining(null);
    if (d === null) return;
    const { what, moved } = d;
    if (what.kind === "make") {
      let items = moved ? during(what, placeOf(e)) : [];
      const line = what.type === "line" || what.type === "arrow";
      if (!moved && !line) {
        const [w, h] = WHITEBOARD_SIZES[what.type];
        items = [{ id: newWhiteboardId(board, what.type), type: what.type, x: what.from.x - (what.type === "text" ? 0 : w / 2), y: what.from.y - h / 2, w, h }];
      }
      if (items.length === 0) return;
      setTool("select");
      setTaken(items.map((i) => i.id));
      if (what.type === "text") return setWriting({ item: items[0]!, fresh: true });
      store([{ do: "put", items: [...items], ...(what.type === "frame" ? { at: 0 } : {}) }]);
      if (what.type === "note" || what.type === "frame") setWriting({ item: items[0]!, fresh: false });
      return;
    }
    if (!moved || what.kind === "pan" || what.kind === "mark") return;
    const items = during(what, placeOf(e));
    if (items.length === 0) return;
    store([{ do: "put", items: [...items] }]);
    if (what.kind === "move" && what.copy) setTaken(items.map((i) => i.id));
  };
  const write = (item: WhiteboardItem): void => {
    if (old || item.type === "pen") return;
    setTaken([item.id]);
    setWriting({ item, fresh: false });
  };
  const onDoubleClick = (e: { readonly clientX: number; readonly clientY: number }): void => {
    if (old || tool !== "select") return;
    const p = placeOf(e);
    const hit = itemAt(board, p, 6 / scale);
    if (hit !== null) return write(hit);
    const [w, h] = WHITEBOARD_SIZES.text;
    setWriting({ item: { id: newWhiteboardId(board, "text"), type: "text", x: p.x, y: p.y - h / 2, w, h }, fresh: true });
  };

  const insert = (items: readonly WhiteboardItem[]): void => {
    if (items.length === 0) return;
    store([{ do: "put", items: [...items] }]);
    setTaken(items.map((i) => i.id));
  };
  const act = (action: BoardAction): boolean => {
    if ((BOARD_TOOLS as readonly string[]).includes(action)) {
      if (old && action !== "hand" && action !== "select") return false;
      setTool(action as BoardTool);
      return true;
    }
    const some = !old && taken.length > 0;
    const ids = [...taken];
    switch (action) {
      case "undo":
        if (!old) undo();
        return !old;
      case "redo":
        if (!old) redo();
        return !old;
      case "all":
        setTaken(board.items.map((i) => i.id));
        return true;
      case "remove":
        if (some) store([{ do: "remove", ids }]);
        setTaken([]);
        return some;
      case "duplicate":
        if (some) insert(copied(board, selected, 24, 24));
        return some;
      case "front":
      case "back":
        if (some) store([{ do: "order", ids, to: action }]);
        return some;
      case "write":
        if (one !== null) write(one);
        return one !== null;
      case "fit":
        canvas.fit();
        return true;
      case "actual-size":
        if (canvas.size !== null) canvas.change((v) => actualSize(v, canvas.size!));
        return true;
      case "zoom-in":
        canvas.zoom(1);
        return true;
      case "zoom-out":
        canvas.zoom(-1);
        return true;
      case "help":
        openKeyboardShortcuts("Whiteboard");
        return true;
      default:
        if (tool !== "select") setTool("select");
        else if (taken.length > 0) setTaken([]);
        else return false;
        return true;
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || (e.target instanceof HTMLElement && e.target.matches("input, textarea"))) return;
    const onBoard = e.target === root.current;
    const arrow = ARROWS[e.key];
    if (e.key === " " && onBoard) space.current = true;
    else if (arrow !== undefined && onBoard && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const by = e.shiftKey ? 10 : 1;
      const items = old ? [] : movedItems(board, new Set(taken), arrow[0] * by, arrow[1] * by);
      if (items.length > 0) store([{ do: "put", items }]);
      else canvas.change((v) => ({ ...v, x: v.x - arrow[0] * 60, y: v.y - arrow[1] * 60 }));
    } else {
      const action = boardAction(e);
      // On a button, Enter is the button's.
      if (action === null || (action === "write" && !onBoard) || !act(action)) return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const onCopy = (e: ClipboardEvent, cut: boolean): void => {
    if (writing !== null || selected.length === 0) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", selected.map((i) => i.text ?? "").filter((t) => t !== "").join("\n"));
    e.clipboardData.setData("text/html", `<meta name="${CLIP}" content="${encodeURIComponent(JSON.stringify({ items: selected }))}">`);
    if (cut) act("remove");
  };
  const onPaste = (e: ClipboardEvent): void => {
    if (writing !== null || old) return;
    const ours = new RegExp(`name="${CLIP}" content="([^"]*)"`).exec(e.clipboardData.getData("text/html"))?.[1];
    const text = e.clipboardData.getData("text/plain").trim();
    if (ours === undefined && text === "") return;
    e.preventDefault();
    const at = middle();
    if (ours !== undefined) {
      let items: readonly WhiteboardItem[] = [];
      try {
        const given = Schema.decodeUnknownOption(Whiteboard)(JSON.parse(decodeURIComponent(ours)));
        if (given._tag === "Some") items = given.value.items;
      } catch {
        // Not a board's.
      }
      const known = new Map(items.map((i) => [i.id, i] as const));
      const around = boundsOf(items.map((i) => itemBox(i, known)));
      if (around !== null) insert(copied(board, items, at.x - around.x - around.width / 2, at.y - around.y - around.height / 2));
      return;
    }
    const [w, h] = WHITEBOARD_SIZES.note;
    const tall = Math.max(h, Math.ceil(text.length / 20) * 21 + 28);
    insert([{ id: newWhiteboardId(board, "note"), type: "note", x: at.x - w / 2, y: at.y - tall / 2, w, h: Math.min(600, tall), text: text.slice(0, WHITEBOARD_TEXT_MAX) }]);
  };
  const paint = (color: WhiteboardColor): void => store([{ do: "put", items: selected.map((i) => ({ ...i, color })) }]);

  const px = (b: Box) => ({ left: (view?.x ?? 0) + b.x * scale, top: (view?.y ?? 0) + b.y * scale, width: b.width * scale, height: b.height * scale });
  const around = drag.current?.what.kind === "make" ? null : boundsOf(selected.map((i) => itemBox(i, byId)));
  const lineTaken = one !== null && isWhiteboardLine(one) ? lineEnds(one, byId) : null;
  const joined = joining === null ? undefined : byId.get(joining);
  const colorNow = selected.length > 0 && selected.every((i) => i.color === selected[0]!.color) ? (selected[0]!.color ?? "plain") : null;
  return (
    <div
      ref={(el) => {
        root.current = el;
        canvas.viewportRef(el);
        return () => canvas.viewportRef(null);
      }}
      role="application"
      aria-label={`${title}, whiteboard`}
      tabIndex={0}
      data-testid="whiteboard"
      data-items={board.items.length}
      data-tool={tool}
      data-saving={saving}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        drag.current = null;
        setDraft([]);
        setMark(null);
      }}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (e.key === " ") space.current = false;
      }}
      onCopy={(e) => onCopy(e, false)}
      onCut={(e) => onCopy(e, !old)}
      onPaste={onPaste}
      className={cn("design-canvas relative min-h-0 flex-1 touch-none overflow-hidden text-text outline-none select-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset", tool === "hand" || old ? "cursor-grab active:cursor-grabbing" : tool === "select" ? "cursor-default" : "cursor-crosshair")}
    >
      {view === null ? null : (
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full">
          <g transform={`translate(${view.x} ${view.y}) scale(${scale})`}>
            {shown.items.map((i) => (i.id === writing?.item.id ? <Item key={i.id} item={{ ...i, text: "" }} twin={twins.has(i.id)} ends={[i.from === undefined ? undefined : byId.get(i.from), i.to === undefined ? undefined : byId.get(i.to)]} /> : <Item key={i.id} item={i} twin={twins.has(i.id)} ends={[i.from === undefined ? undefined : byId.get(i.from), i.to === undefined ? undefined : byId.get(i.to)]} />))}
          </g>
        </svg>
      )}
      <ul className="sr-only" aria-label="Items">
        {board.items.map((i) => (
          <li key={i.id}>
            {i.type} {i.text}
          </li>
        ))}
      </ul>
      {board.items.length === 0 && draft.length === 0 && writing === null ? <p className="pointer-events-none absolute inset-0 flex items-center justify-center p-8 text-center text-ui-sm text-text-muted">{old ? "Nothing was drawn yet." : "Pick a tool, double-click to write, or ask the agent to draw."}</p> : null}
      {joined === undefined ? null : <div className="pointer-events-none absolute rounded-md ring-2 ring-tint" style={px(itemBox(joined, byId))} />}
      {mark === null ? null : <div className="pointer-events-none absolute border border-tint bg-tint/10" style={px(mark)} />}
      {around === null || lineTaken !== null || view === null ? null : (
        <div data-testid="board-selection" className="pointer-events-none absolute rounded-sm ring-1 ring-tint" style={px(around)}>
          {one === null || old || writing !== null
            ? null
            : (Object.keys(CORNERS) as Corner[]).map((c) => (
                <span
                  key={c}
                  data-testid={`board-corner-${c}`}
                  onPointerDown={(e) => begin(e, { kind: "resize", from: placeOf(e), corner: c, item: one })}
                  className={cn("pointer-events-auto absolute size-2.5 -translate-1/2 rounded-xs border border-tint bg-bg", CORNERS[c])}
                  style={{ left: c.endsWith("w") ? 0 : "100%", top: c.startsWith("n") ? 0 : "100%" }}
                />
              ))}
        </div>
      )}
      {lineTaken === null || one === null || view === null || old
        ? null
        : (["from", "to"] as const).map((end, n) => (
            <span
              key={end}
              data-testid={`board-end-${end}`}
              onPointerDown={(e) => begin(e, { kind: "end", end, item: one })}
              className="absolute size-3 -translate-1/2 cursor-move rounded-full border border-tint bg-bg"
              style={{ left: view.x + lineTaken[n * 2]! * scale, top: view.y + lineTaken[n * 2 + 1]! * scale }}
            />
          ))}
      {writing === null || view === null ? null : (
        <WriteBox
          key={writing.item.id}
          item={writing.item}
          box={itemBox(writing.item, byId)}
          place={px}
          scale={scale}
          onDone={(text) => {
            const { item, fresh } = writing;
            setWriting(null);
            root.current?.focus({ preventScroll: true });
            if (fresh && text.trim() === "") return;
            const lines = text.split("\n").length;
            const grown = item.type === "text" && fresh ? { h: Math.max(item.h, lines * 32), w: Math.max(item.w, Math.max(...text.split("\n").map((l) => l.length)) * 11) } : {};
            if (fresh || text !== (item.text ?? "")) store([{ do: "put", items: [{ ...item, ...grown, text }] }]);
            if (fresh) setTaken([item.id]);
          }}
        />
      )}
      <div onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} className="contents cursor-auto">
        {old || selected.length === 0 || writing !== null ? null : (
          <div role="toolbar" aria-label="The items taken" data-testid="board-style" className="absolute inset-x-0 bottom-16 mx-auto flex w-fit max-w-full items-center gap-1 rounded-xl border border-menu-border bg-menu-bg p-1.5 shadow-menu">
            {WHITEBOARD_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={c === "plain" ? "No colour" : c}
                title={c === "plain" ? "No colour" : c.replace(/^./, (l) => l.toUpperCase())}
                aria-pressed={colorNow === c}
                data-testid={`board-color-${c}`}
                onClick={() => paint(c)}
                className="size-5 shrink-0 rounded-full border border-text-muted outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-tint"
                style={c === "plain" ? undefined : { backgroundColor: WHITEBOARD_INK[c].fill, borderColor: WHITEBOARD_INK[c].line }}
              />
            ))}
            <ToolDivider />
            <ToolButton label="Duplicate" hint={boardKeyOf("duplicate")} icon="copy" testId="board-duplicate" onClick={() => act("duplicate")} />
            <ToolButton label="Remove" hint={boardKeyOf("remove")} icon="delete" testId="board-remove" onClick={() => act("remove")} />
          </div>
        )}
        <div role="toolbar" aria-label="Whiteboard tools" className={TOOL_BAR}>
                      {(old ? (["hand"] as const) : BOARD_TOOLS).map((t) => (
            <ToolButton key={t} label={NAMES[t]} hint={boardKeyOf(t)} icon={ICONS[t]} on={tool === t || (old && t === "hand")} testId={`board-tool-${t}`} onClick={() => setTool(t)} />
            ))}
        </div>
        <button
          type="button"
          aria-label="Fit the whiteboard"
          title={`Fit the whiteboard (${boardKeyOf("fit")})`}
          data-testid="board-zoom"
          onClick={canvas.fit}
          className="absolute top-3 left-3 h-7 w-12 rounded-md border border-menu-border bg-menu-bg text-ui-sm text-text-muted tabular-nums shadow-menu outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring"
        >
          {view === null ? "" : `${Math.round(scale * 100)}%`}
        </button>
      </div>
    </div>
  );
}

function WriteBox({ item, box, place, scale, onDone }: { item: WhiteboardItem; box: Box; place: (box: Box) => { readonly left: number; readonly top: number; readonly width: number; readonly height: number }; scale: number; onDone: (text: string) => void }) {
  const over = useRef(false);
  const words = drawnItem({ ...item, text: "x" }, new Map()).words;
  // A line's words are written at its middle, a frame's over it.
  const at = place(isWhiteboardLine(item) ? { x: box.x + box.width / 2 - 80, y: box.y + box.height / 2 - 14, width: 160, height: 28 } : item.type === "frame" ? { x: box.x, y: box.y - 26, width: Math.min(box.width, 280), height: 24 } : box);
  const paper = item.type === "note" || (item.color !== undefined && item.color !== "plain" && item.type !== "text" && item.type !== "frame" && !isWhiteboardLine(item));
  const done = (text: string): void => {
    if (over.current) return;
    over.current = true;
    onDone(text);
  };
  return (
    <textarea
      ref={(el) => {
        if (el === null || document.activeElement === el) return;
        el.focus({ preventScroll: true });
        el.select();
      }}
      data-testid="board-words"
      aria-label={`Words of the ${item.type}`}
      defaultValue={item.text ?? ""}
      maxLength={WHITEBOARD_TEXT_MAX}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={(e) => done(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        // Enter goes to the next line; a line's and a frame's words are one line.
        const oneLine = item.type === "frame" || isWhiteboardLine(item);
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey || oneLine))) {
          e.preventDefault();
          done(e.currentTarget.value);
        }
      }}
      className={cn("absolute resize-none rounded-sm bg-transparent leading-snug outline-none select-text", words?.place === "top" ? "text-left" : "text-center", !paper && "bg-surface ring-1 ring-tint")}
      style={{ ...at, minWidth: 120, minHeight: 28, padding: item.type === "note" ? 14 * scale : 4, fontSize: Math.max(11, (words?.size ?? 14) * scale), ...(paper && words !== null ? { color: words.color } : {}) }}
    />
  );
}
