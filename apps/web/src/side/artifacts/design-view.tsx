import { modHeld, modOnly } from "@/lib/os";
import { alignScreens, type Artifact, DESIGN_ALIGNS, DESIGN_SIZE, type DesignAlign, type DesignComments, type DesignEdit, type DesignPeer, type DesignPoint, designValues, type ExportKind, type GrantedDesign, type GrantedScreen, newGroup, pageOf, pageOfPlace, pagesOf, withGroups } from "@aftermath/contracts";
import { type ClipboardEvent, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { pushNoticeToast } from "@/board/toast-store";
import { useDesignStickies } from "@/data/design-stickies";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { TOOL_BAR, ToolButton, ToolDivider } from "./canvas-tools";
import { actualSize, type Box, boundsOf } from "./canvas-view";
import { type DesignMode, DesignCanvas, EMPTY_PAGE, fromTheEnd, hasWords, isFree, NameBox, pathsIn, pickedIn, placedAt, sameElement, spotOf, type Taken, TAKEN_MAX, useCanvas, useDesignTools } from "./design-canvas";
import { clearClip, clipNow, copyElements, copyScreens } from "./design-clip";
import { ColumnsPanel, FIRST_GRID } from "./design-columns";
import type { DesignEdits } from "./design-edits";
import { copyExport, EXPORT_NAMES, type ExportOf, saveExport } from "./design-export";
import { FindPanel } from "./design-find";
import { RULER } from "./design-guides";
import { resized, translated } from "./design-geometry";
import { DESIGN_KEYS, type DesignAction, designAction, passesBox } from "./design-keys";
import { LayersPanel } from "./design-layers";
import { type DesignLive } from "./design-live";
import { CommentsPanel, useAgentLabel } from "./design-notes";
import { PeerList, PeerMarks, peerName } from "./design-peers";
import { DesignPlay } from "./design-play";
import { cssText, hexOf, lookOf } from "./design-properties";
import { askLayers, askNear, askStack, dropGroup, type Layer, previewGroup, previewOrder, screenAt } from "./design-pick";
import { pathOn } from "./design-paths";
import { PropertiesPanel, useElementStyles } from "./design-properties-panel";
import { Stickies } from "./design-stickies";
import { DesignSystemItems } from "./design-system-menu";
import { TweaksPanel } from "./design-tweaks";

/*
 * A design in the side panel: its canvas, page by page, the tools over it (move, select, comment,
 * layers, tweaks, properties, guides, find, zoom, play), and their keys. What the owner changes here is stored at once, with
 * no agent; an earlier version is only looked at and played.
 */

const ARROW_STEP = 60;
/** How much of the page shows around a pointer one goes to. */
const AROUND = 900;
const NUDGE = { one: 1, many: 10 } as const;
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** A slider's value is stored once it rests. */
const REST_MS = 300;
const keyOf = (action: DesignAction): string => {
  const k = DESIGN_KEYS.find((one) => one.action === action)!;
  return (k.shown ?? [k.keys[0].toUpperCase()]).join("");
};

const Tool = ({ action, ...rest }: { action: DesignAction; label: string; icon: IconName; on?: boolean; testId: string; onClick: () => void }) => <ToolButton hint={keyOf(action)} {...rest} />;

const ALIGN_NAMES: Readonly<Record<DesignAlign, string>> = { left: "Left edges", center: "Centres, across", right: "Right edges", top: "Top edges", middle: "Centres, down", bottom: "Bottom edges", "spread-x": "Spread across", "spread-y": "Spread down" };
/** The styles copied last, for any design. */
let look: Readonly<Record<string, string>> | null = null;
/** Further than any element has siblings: to the end, or the start. */
const ALL_THE_WAY = 100_000;
const NOT_SIDE_BY_SIDE = "Only elements that stand side by side can be grouped.";
const takenOf = (screenId: string, l: Layer): Taken => ({ target: l.target, box: l.box, screenId });

/** The values as the owner drags them, over the stored ones. */
const useLiveTweaks = (design: GrantedDesign, edits: DesignEdits) => {
  const [live, setLive] = useState<Readonly<Record<string, string>>>({});
  const waiting = useRef(live);
  const timer = useRef(0);
  const rest = (): void => {
    window.clearTimeout(timer.current);
    const all = Object.entries(waiting.current);
    waiting.current = {};
    if (all.length > 0) void edits.edit(all.map(([tweak, value]): DesignEdit => ({ do: "set-tweak", tweak, value })));
    setLive({});
  };
  const last = useRef(rest);
  last.current = rest;
  useEffect(() => () => last.current(), []);
  const set = (id: string, value: string, done: boolean): void => {
    waiting.current = { ...waiting.current, [id]: value };
    setLive(waiting.current);
    window.clearTimeout(timer.current);
    if (done) rest();
    else timer.current = window.setTimeout(() => last.current(), REST_MS);
  };
  const tweaks = useMemo(() => design.tweaks.map((t) => (live[t.id] === undefined ? t : { ...t, value: live[t.id]! })), [design.tweaks, live]);
  return { tweaks, set };
};

export function DesignView({
  artifact,
  design,
  edits,
  live,
  old,
  notes,
  version,
  onVersion,
  onOpen,
}: {
  artifact: Artifact;
  design: GrantedDesign;
  edits: DesignEdits;
  live: DesignLive;
  /** An earlier version. */
  old: boolean;
  notes: DesignComments | null;
  version: number;
  onVersion: (version: number) => void;
  /** Another artifact in this one's place. */
  onOpen: (id: string) => void;
}) {
  const tools = useDesignTools();
  const pages = pagesOf(design);
  const [picked, setPage] = useState<string | null>(null);
  const page = pages.find((p) => p.id === picked) ?? pages[0]!;
  const there = useMemo(() => design.screens.filter((s) => pageOf(design, s) === page.id), [design, page.id]);
  const shown = useMemo(() => there.filter((s) => s.hidden !== true), [there]);
  const canvas = useCanvas(useMemo(() => (shown.length === 0 ? [EMPTY_PAGE] : shown), [shown]), page.id);
  const { tweaks, set } = useLiveTweaks(design, edits);
  const [layers, setLayers] = useState(false);
  const [tweaking, setTweaking] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const [namingPage, setNamingPage] = useState<"new" | "this" | null>(null);
  const [removing, setRemoving] = useState<{ readonly screens: readonly GrantedScreen[] } | { readonly page: string } | null>(null);
  const [panel, setPanel] = useState(false);
  const [finding, setFinding] = useState(false);
  const [rulers, setRulers] = useState(false);
  const [columns, setColumns] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [drawn, setDrawn] = useState(0);
  const onDrawn = useCallback(() => setDrawn((n) => n + 1), []);
  const [hidden, setHidden] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [pointed, setPointed] = useState<{ readonly screenId: string; readonly box: Box } | null>(null);
  /** Everything under the place the menu was opened at, the innermost first. */
  const [stack, setStack] = useState<readonly (Taken & { readonly name: string })[]>([]);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const body = useRef<HTMLDivElement>(null);
  /** The pages there were when the owner made one: the one that joins them is shown. */
  const before = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const made = before.current === null ? undefined : design.pages.find((p) => !before.current!.has(p.id));
    if (made === undefined) return;
    before.current = null;
    setPage(made.id);
  }, [design.pages]);
  /** The same for copies of screens. */
  const copying = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const made = copying.current === null ? [] : design.screens.filter((s) => !copying.current!.has(s.id));
    if (made.length === 0) return;
    copying.current = null;
    tools.setTaken(made.map((s) => s.id));
  }, [design.screens]);
  const duplicateScreens = (all: readonly DesignEdit[]): void => {
    copying.current = new Set(design.screens.map((s) => s.id));
    void edits.edit(all).then((ok) => {
      if (!ok) copying.current = null;
    });
  };
  const flow = shown.filter((s) => s.rev !== null);
  const takenAll = there.filter((s) => tools.taken.includes(s.id));
  const taken = takenAll.length === 1 ? takenAll[0]! : null;
  const free = takenAll.filter((s) => s.locked !== true);
  const values = useMemo(() => designValues({ ...design, tweaks }), [design, tweaks]);
  const colors = useMemo(() => values.flatMap((t) => (hexOf(t.value) === null ? [] : [{ id: t.id, value: t.value }])), [values]);
  const elements = pickedIn(tools.spot).filter((t) => t.target.selector !== "");
  const selectors = elements.map((t) => t.target.selector);
  const screenOf = (id: string): GrantedScreen | undefined => design.screens.find((s) => s.id === id);
  const within = design.screens.filter((s) => elements.some((t) => t.screenId === s.id));
  const styles = useElementStyles(frames, elements.flatMap((t) => { const screen = screenOf(t.screenId); return screen === undefined ? [] : [{ screen, selector: t.target.selector }]; }), drawn, edits);
  const canStyle = !old && elements.length > 0 && within.every((s) => s.locked !== true);
  const remote = isRemoteWindow();
  const stickies = useDesignStickies(artifact.id);
  const labelOf = useAgentLabel();
  const selfIsOwner = useIsHostOwner();
  const nameOfPeer = (p: DesignPeer): string => peerName(p, selfIsOwner, labelOf);
  const peers = old ? [] : live.peers;
  const pointer = useRef<DesignPoint | null>(null);
  const takenHere = (tools.spot === null ? tools.taken : [...new Set([tools.spot.screenId, ...elements.map((t) => t.screenId)])].filter((id) => pageOfPlace(id) === null)).join(" ");
  const tellPeers = (): void => live.point(old || pointer.current?.page !== page.id ? null : pointer.current, old || takenHere === "" ? [] : takenHere.split(" "));
  useEffect(tellPeers, [live.point, old, page.id, takenHere]);
  const onPointer = (e: PointerEvent<HTMLDivElement>): void => {
    const { view } = canvas;
    if (view === null || peers.length === 0) return;
    const box = e.currentTarget.getBoundingClientRect();
    pointer.current = { page: page.id, x: Math.round((e.clientX - box.left - view.x) / view.scale), y: Math.round((e.clientY - box.top - view.y) / view.scale) };
    tellPeers();
  };
  const focusCanvas = (): void => body.current?.querySelector<HTMLElement>('[data-testid="design-canvas"]')?.focus();
  // The box that had the keys is gone with the selection: they are the canvas's again.
  const hadSpot = useRef(false);
  useEffect(() => {
    if (hadSpot.current && tools.spot === null && document.activeElement === document.body) focusCanvas();
    hadSpot.current = tools.spot !== null;
  }, [tools.spot]);

  // A comment opened from the list may be on another page.
  const commented = notes?.comments.find((c) => c.id === tools.comment)?.screenId;
  useEffect(() => {
    const onPage = commented === undefined ? null : pageOfPlace(commented);
    if (onPage !== null) return setPage(onPage);
    const on = design.screens.find((s) => s.id === commented);
    if (on !== undefined) setPage(pageOf(design, on));
  }, [tools.comment]);

  const turnTo = (id: string): void => {
    setPage(id);
    tools.setScreen(null);
    tools.setSpot(null);
  };
  const toScreen = (s: GrantedScreen): void => canvas.show(s);
  const step = (by: 1 | -1): void => {
    if (shown.length === 0) return;
    const at = shown.findIndex((s) => s.id === tools.taken.at(-1));
    const next = shown[at === -1 ? (by === 1 ? 0 : shown.length - 1) : (at + by + shown.length) % shown.length]!;
    tools.setScreen(next.id);
    toScreen(next);
  };
  const setAll = (screens: readonly GrantedScreen[], set: Partial<Extract<DesignEdit, { do: "screen" }>>): void => void edits.edit(screens.map((s) => ({ do: "screen", screen: s.id, ...set })));
  const hideScreen = (s: GrantedScreen): void => setAll([s], { hidden: s.hidden !== true });
  const lock = (screens: readonly GrantedScreen[]): void => setAll(screens, { locked: screens.some((s) => s.locked !== true) });
  const goTo = (id: string): void => {
    const s = design.screens.find((one) => one.id === id);
    if (s === undefined) return;
    setPage(pageOf(design, s));
    tools.setMode("move");
    tools.setScreen(s.id);
    // Another page's view is there with the next drawing.
    if (pageOf(design, s) === page.id) toScreen(s);
  };
  const copyStyles = (): void => {
    if (styles.seen === null) return;
    look = lookOf(styles.seen[0]!.shown);
    pushNoticeToast("Copied the styles.");
  };
  const onElements = (act: "remove-element" | "duplicate-element"): void => {
    const { spot } = tools;
    const asked = fromTheEnd(elements, styles.seen);
    const since = refused.current;
    const now = (): void => {
      if (since !== refused.current) return;
      styles.flush();
      // Moved just before: the one that was meant, where it stands now.
      const followed = asked.length === 1 ? movedTo(spot) : null;
      const all = followed === null ? asked : [followed];
      const paths = pathsIn(all);
      // The copies are taken: a drag or an arrow is about them.
      const next = act === "remove-element" ? null : spotOf(all.map((t, i) => ({ ...t, target: { ...t.target, selector: paths[i]!.copy } })));
      const before = followed === null ? spot : spotOf(all);
      // Keys that wait behind this one were about what is gone, or are about the copy.
      if (next === null) refused.current++;
      lately.current = next === null || all.length !== 1 ? null : { spots: new Set([...(followed === null ? [] : lately.current!.spots), spot, next]), to: pickedIn(next)[0]!, line: false };
      tools.setSpot(next);
      void edits
        .edit(all.map((t) => ({ do: act, screen: t.screenId, selector: t.target.selector })), undefined, { before: () => tools.setSpot(before), after: () => tools.setSpot(next) })
        .then((ok) => {
          if (ok) return;
          lately.current = null;
          tools.setSpot(before);
        });
    };
    ordering.current = ordering.current.then(now).catch(() => undefined);
  };
  /** Takes these elements, in Select. */
  const take = (all: readonly Taken[]): void => {
    const spot = spotOf(all.filter((t) => t.target.selector !== ""));
    if (spot === null) return;
    if (tools.mode !== "select") tools.setMode("select");
    tools.setSpot(spot);
  };
  /** Undo or redo; elements that may stand elsewhere then are let go. */
  const goBack = (way: () => boolean): void => {
    styles.flush();
    lately.current = null;
    if (way() && elements.length > 0) tools.setSpot(null);
  };
  const near = async (t: Taken, how: Parameters<typeof askNear>[3]): Promise<Taken[]> => {
    const s = screenOf(t.screenId);
    return s === undefined ? [] : ((await askNear(frames.current.get(s.id), s, t.target.selector, how)) ?? []).map((l) => takenOf(s.id, l));
  };
  const goInside = async (): Promise<void> => {
    const [one] = elements;
    if (one === undefined) {
      const s = taken!;
      const first = (await askLayers(frames.current.get(s.id), s))?.find((l) => l.target.selector !== "");
      return first === undefined ? undefined : take([takenOf(s.id, first)]);
    }
    if (hasWords(one.target) && screenOf(one.screenId)?.locked !== true) {
      take([one]);
      return tools.write(one);
    }
    const inner = await near(one, "children");
    if (inner.length > 0) take([inner[0]!]);
  };
  const goOutside = async (one: Taken): Promise<void> => {
    const outer = await near(one, "parent");
    if (outer.length > 0) return take(outer);
    tools.setMode("move");
    tools.setScreen(one.screenId);
    focusCanvas();
  };
  const takeMatching = async (one: Taken): Promise<void> => {
    const found = await Promise.all(
      shown.filter((s) => s.rev !== null && s.id !== one.screenId).map(async (s) => ((await askLayers(frames.current.get(s.id), s)) ?? []).filter((l) => l.target.selector === one.target.selector && l.target.kind === one.target.kind).map((l) => takenOf(s.id, l))),
    );
    take([one, ...found.flat()]);
  };
  /** One order after the other: each is about where the one before it left the element. */
  const ordering = useRef<Promise<unknown>>(Promise.resolve());
  const lately = useRef<{ /** Every selection since the first of these orders: a key may have been pressed on any. */ readonly spots: ReadonlySet<typeof tools.spot>; readonly to: Taken; /** By an arrow, one place on in its line. */ readonly line: boolean } | null>(null);
  /** Where the one element of this selection stands now, when it was moved since. */
  const movedTo = (spot: typeof tools.spot): Taken | null => (spot !== null && lately.current?.spots.has(spot) === true ? lately.current.to : null);
  /** Groupings that were not stored, and removals: what was asked before one is about a page that is gone. */
  const refused = useRef(0);
  const order = (asked: Taken, by: number, copy: boolean, line = false): void => {
    if (by === 0 && !copy) return;
    const { spot } = tools;
    const since = refused.current;
    ordering.current = ordering.current.then(() => (since === refused.current ? orderNow(movedTo(spot) ?? asked, by, copy, spot, line) : undefined)).catch(() => undefined);
  };
  /** Until the page has it moved; what is stored follows by itself. */
  const orderNow = async (one: Taken, by: number, copy: boolean, spot: typeof tools.spot, line: boolean): Promise<void> => {
    const s = screenOf(one.screenId);
    if (s === undefined) return;
    const about = { screen: one.screenId, selector: one.target.selector };
    styles.flush();
    const frame = () => frames.current.get(s.id);
    const now = await previewOrder(frame, s, one.target.selector, by);
    if (now === "end" && !copy) return;
    const moved = now === null || now === "end" || now.target.selector === "" ? null : takenOf(s.id, now);
    // A copy stands where it was: one more of its kind before it, when it went on.
    const next = moved === null ? spotOf([one]) : spotOf([copy ? { ...moved, target: { ...moved.target, selector: pathOn(moved.target.selector, by > 0 ? 1 : 0) } } : moved]);
    const round = { before: () => tools.setSpot(spotOf([one])), after: () => tools.setSpot(next) };
    const known = lately.current?.to === one ? lately.current.spots : [];
    lately.current = { spots: new Set([...known, spot, next]), to: next === null ? one : pickedIn(next)[0]!, line };
    round.after();
    // The copy stands right after it: one more to pass on the way on.
    const all: DesignEdit[] = copy ? [{ do: "duplicate-element", ...about }, ...(by === 0 ? [] : [{ do: "move-element", ...about, selector: pathOn(about.selector, 0), by: by > 0 ? by + 1 : by } as const])] : [{ do: "move-element", ...about, by }];
    void edits.edit(all, undefined, round).then((ok) => {
      if (ok) return;
      round.before();
      if (moved !== null) void previewOrder(frame, s, moved.target.selector, -by);
    });
  };
  /** A grouping is on its way: what is taken now has other paths in a moment. */
  const grouping = useRef<string | null>(null);
  /** It is taken now, and keys go on once that is drawn: until then they would be about the old paths. */
  const regrouped = useRef(false);
  useLayoutEffect(() => {
    if (!regrouped.current) return;
    regrouped.current = false;
    grouping.current = null;
  }, [tools.spot]);
  /** Puts the taken elements in a group, or takes one apart. */
  const regroup = (how: "group" | "ungroup"): void => {
    if (grouping.current !== null) return;
    const { spot } = tools;
    const all = fromTheEnd(elements, styles.seen).reverse();
    const [s] = within;
    if (within.length !== 1 || (how === "group" && all.length < 2)) return pushNoticeToast(NOT_SIDE_BY_SIDE);
    // A change of a design holds as many: one for each, and the group itself.
    if (all.length >= TAKEN_MAX) return pushNoticeToast(`Group at most ${TAKEN_MAX - 1} elements at once.`);
    const key = crypto.randomUUID();
    grouping.current = key;
    const free = (): void => {
      if (grouping.current !== key) return;
      regrouped.current = false;
      grouping.current = null;
    };
    const since = refused.current;
    ordering.current = ordering.current
      .then(async () => {
        if (since !== refused.current) return;
        styles.flush();
        // Moved just before: from where it stands now.
        const paths = (all.length === 1 ? [movedTo(spot) ?? all[0]!] : all).map((t) => t.target.selector);
        const frame = frames.current.get(s!.id);
        const done = await previewGroup(frame, s!, how, paths, key);
        if (done === null || done === "no" || done.each.length >= TAKEN_MAX) {
          dropGroup(frame, key);
          return pushNoticeToast(done === "no" && how === "group" ? NOT_SIDE_BY_SIDE : `Couldn't ${how} ${how === "group" ? "them" : "it"}.`);
        }
        const next = spotOf(done.made.filter((l) => l.target.selector !== "").map((l) => takenOf(s!.id, l)));
        const round = { before: () => tools.setSpot(spot), after: () => tools.setSpot(next) };
        round.after();
        const placed = done.each.map((e): DesignEdit => ({ do: "style", screen: s!.id, selectors: [e.selector], set: e.set }));
        const last: DesignEdit = how === "group" ? { do: "group-elements", screen: s!.id, selectors: paths, set: done.set } : { do: "ungroup-element", screen: s!.id, selector: paths[0]! };
        const stored = edits.edit([...placed, last], undefined, round);
        regrouped.current = true;
        // The next one waits: were this one refused, the page goes back first.
        if (await stored) return;
        refused.current++;
        dropGroup(frame, key);
        round.before();
      })
      .catch(() => undefined)
      .finally(free);
  };
  const isGroup = elements.length === 1 && elements[0]!.target.kind === "area";
  const loose = canStyle && styles.seen !== null && styles.seen.length === elements.length && styles.seen.every(isFree);
  /** Freely placed elements in line with each other; one alone, with its screen. */
  const align = (how: DesignAlign): boolean => {
    if (elements.length === 0) {
      const moves = old ? [] : alignScreens(takenAll, how);
      if (moves.length > 0) void edits.edit(moves);
      return moves.length > 0;
    }
    if (!loose || within.length !== 1) return false;
    const [s] = within;
    // What is in another of them goes with it.
    const boxes = styles.seen!.flatMap((one, i) => (one.inside ? [] : [{ ...one.full, id: String(i), name: "", rev: null }]));
    const moves = alignScreens(boxes.length > 1 ? boxes : [...boxes, { id: "screen", name: "", rev: null, x: 0, y: 0, width: s!.width, height: s!.height, locked: true }], how);
    if (moves.length === 0) return false;
    styles.set(
      styles.seen!.map((one, i): Readonly<Record<string, string>> => {
        const m = moves.find((move) => "screen" in move && move.screen === String(i)) as { readonly x?: number; readonly y?: number } | undefined;
        return m === undefined ? {} : { translate: translated(one.shown["translate"] ?? "", (m.x ?? one.full.x) - one.full.x, (m.y ?? one.full.y) - one.full.y) };
      }),
      true,
    );
    return true;
  };
  const copy = (cut: boolean): void => {
    if (elements.length === 0) {
      copyScreens(artifact.id, cut ? free : takenAll, cut);
      return pushNoticeToast(cut ? "Paste them on another page to move them there." : `Copied ${takenAll.length === 1 ? takenAll[0]!.name : `${takenAll.length} screens`}.`);
    }
    const all = fromTheEnd(elements, styles.seen);
    styles.flush();
    void (old ? Promise.resolve(version) : edits.settled()).then((at) => copyElements(artifact.id, at, all)).then((ok) => {
      if (!ok) return pushNoticeToast("Couldn't copy it.");
      if (cut) onElements("remove-element");
    });
  };
  const paste = (): void => {
    const clip = clipNow();
    if (clip === null || old) return;
    if (clip.kind === "screens") {
      const there = design.screens.filter((s) => clip.ids.includes(s.id));
      if (clip.design !== artifact.id || there.length === 0) return pushNoticeToast("Screens are pasted in the design they come from.");
      if (!clip.cut) return duplicateScreens(there.map((s) => ({ do: "duplicate", screen: s.id, page: page.id })));
      const moved = there.filter((s) => s.locked !== true && pageOf(design, s) !== page.id);
      if (moved.length === 0) return;
      clearClip();
      return void edits.edit(moved.map((s) => ({ do: "screen", screen: s.id, page: page.id }))).then((ok) => ok && tools.setTaken(moved.map((s) => s.id)));
    }
    const target = elements.at(-1);
    const screens = target === undefined ? takenAll.filter((s) => s.rev !== null) : [screenOf(target.screenId)!];
    if (screens.length === 0) return pushNoticeToast("Take the screen to paste it in first.");
    if (screens.some((s) => s.locked === true)) return pushNoticeToast("That screen is locked.");
    const html = clip.parts.map((p) => p.html).join("\n");
    styles.flush();
    // The others may stand further on once it is in, and this one may not be the only one of its kind.
    if (target !== undefined) tools.setSpot(spotOf([{ ...target, target: { ...target.target, selector: pathOn(target.target.selector, 0) } }]));
    void edits.edit(screens.map((s) => ({ do: "insert-element", screen: s.id, html, ...(target === undefined ? {} : { after: target.target.selector }) })));
  };
  const onPaste = (e: ClipboardEvent<HTMLDivElement>): void => {
    const at = e.target instanceof HTMLElement ? e.target : null;
    const clip = clipNow();
    if (at === null || clip === null || (at.matches("input, textarea, select, [contenteditable]") && !at.matches("[data-canvas-keys]"))) return;
    // Something else was copied since: it is the box's.
    if (e.clipboardData.getData("text/plain").replace(/\r\n/g, "\n").trim() !== clip.text.replace(/\r\n/g, "\n").trim()) return;
    e.preventDefault();
    paste();
  };
  const toggleStyle = (name: string, on: string, off: string, isOn: (value: string) => boolean): boolean => {
    if (!canStyle || styles.seen === null) return false;
    styles.set({ [name]: styles.seen.every((s) => isOn(s.shown[name] ?? "")) ? off : on }, true);
    return true;
  };
  const flip = (across: boolean): boolean => {
    if (!canStyle || styles.seen === null) return false;
    styles.set(
      styles.seen.map((s): Readonly<Record<string, string>> => {
        if (s.inside) return {};
        const [x = "1", y = x] = (s.shown["scale"] ?? "none").replace("none", "1").split(" ");
        const to = across ? [-Number(x), Number(y)] : [Number(x), -Number(y)];
        return { scale: to[0] === 1 && to[1] === 1 ? "none" : `${to[0]} ${to[1]}` };
      }),
      true,
    );
    return true;
  };
  const play = (from?: string): void => {
    const start = flow.find((s) => s.id === (from ?? tools.screen)) ?? flow[0];
    if (start !== undefined) setPlaying(start.id);
  };
  const mode = (next: DesignMode): void => tools.setMode(tools.mode === next ? "move" : next);

  const run = (action: DesignAction): boolean => {
    const own = !old;
    const act = (on: boolean, what: () => void): boolean => {
      if (on) what();
      return on;
    };
    switch (action) {
      case "play":
        return act(flow.length > 0, play);
      case "move":
        return act(own, () => tools.setMode("move"));
      case "hand":
        return act(own, () => mode("hand"));
      case "select":
      case "comment":
      case "note":
        return act(own && !(remote && action !== "select"), () => mode(action));
      case "layers":
        return act(true, () => setLayers((o) => !o));
      case "tweaks":
        return act(true, () => setTweaking((o) => !o));
      case "fit":
        return act(true, canvas.fit);
      case "actual-size":
        return act(canvas.size !== null, () => canvas.change((v) => actualSize(v, canvas.size!)));
      case "zoom-to-screen":
        return act(shown.length > 0, () => {
          const boxes = elements.flatMap((t, i) => { const s = screenOf(t.screenId); const b = styles.seen?.[i]?.box ?? t.box; return s === undefined ? [] : [{ ...b, x: b.x + s.x, y: b.y + s.y }]; });
          canvas.show(boundsOf(boxes) ?? boundsOf(shown.filter((s) => tools.taken.includes(s.id))) ?? shown[0]!);
        });
      case "zoom-in":
        return act(true, () => canvas.zoom(1));
      case "zoom-out":
        return act(true, () => canvas.zoom(-1));
      case "next-screen":
        return act(true, () => step(1));
      case "previous-screen":
        return act(true, () => step(-1));
      case "next-page":
      case "previous-page": {
        const next = pages[pages.indexOf(page) + (action === "next-page" ? 1 : -1)];
        return act(next !== undefined, () => turnTo(next!.id));
      }
      case "rename":
        return act(own && taken !== null && taken.locked !== true, () => tools.setNaming(taken!.id));
      case "duplicate":
        if (canStyle) return act(true, () => onElements("duplicate-element"));
        return act(own && takenAll.length > 0, () => duplicateScreens(takenAll.map((s) => ({ do: "duplicate", screen: s.id }))));
      case "hide":
        return act(own && free.length > 0, () => setAll(free, { hidden: free.some((s) => s.hidden !== true) }));
      case "remove":
        if (canStyle) return act(true, () => onElements("remove-element"));
        return act(own && free.length > 0, () => setRemoving({ screens: free }));
      case "properties":
        return act(true, () => setPanel((o) => !o));
      case "lock":
        return act(own && takenAll.length > 0, () => lock(takenAll));
      case "select-all":
        if (elements[0] !== undefined) return act(own, () => void near(elements[0]!, "siblings").then(take));
        return act(own && shown.length > 0, () => {
          tools.setMode("move");
          tools.setTaken(shown.map((s) => s.id));
        });
      case "invert":
        if (elements[0] !== undefined) return act(own, () => void near(elements[0]!, "siblings").then((all) => take(all.filter((t) => !elements.some((o) => sameElement(o, t))))));
        return act(own && takenAll.length > 0, () => tools.setTaken(shown.filter((s) => !tools.taken.includes(s.id)).map((s) => s.id)));
      case "matching":
        return act(own && elements.length > 0, () => void takeMatching(elements[0]!));
      case "inside":
        return act(own && (elements.length > 0 || (tools.spot === null && taken !== null && taken.rev !== null && taken.hidden !== true)), () => void goInside());
      case "outside":
        return act(own && elements.length > 0, () => void goOutside(elements[0]!));
      case "next-sibling":
      case "previous-sibling":
        if (elements[0] !== undefined) return act(own, () => void near(elements[0]!, action === "next-sibling" ? "next" : "previous").then(take));
        return act(own && takenAll.length > 0, () => step(action === "next-sibling" ? 1 : -1));
      case "copy":
        return act(elements.length > 0 || takenAll.length > 0, () => copy(false));
      case "cut":
        return act(elements.length > 0 ? canStyle : own && free.length > 0, () => copy(true));
      case "forward":
      case "backward":
      case "to-front":
      case "to-back":
        return act(canStyle && elements.length === 1, () => order(elements[0]!, { forward: 1, backward: -1, "to-front": ALL_THE_WAY, "to-back": -ALL_THE_WAY }[action], false));
      case "align-left":
      case "align-center":
      case "align-right":
      case "align-top":
      case "align-middle":
      case "align-bottom":
      case "align-spread-x":
      case "align-spread-y":
        return align(action.replace("align-", "") as DesignAlign);
      case "flip-x":
      case "flip-y":
        return flip(action === "flip-x");
      case "bold":
        return toggleStyle("font-weight", "700", "400", (v) => Number(v) >= 600);
      case "italic":
        return toggleStyle("font-style", "italic", "normal", (v) => v === "italic");
      case "underline":
        return toggleStyle("text-decoration-line", "underline", "none", (v) => v.includes("underline"));
      case "group":
        if (elements.length > 0) return act(canStyle && elements.length > 1, () => regroup("group"));
        return act(own && free.length > 1, () => setAll(free, { group: newGroup(design.screens) }));
      case "ungroup":
        if (elements.length > 0) return act(canStyle && isGroup, () => regroup("ungroup"));
        return act(own && free.some((s) => s.group), () => setAll(free.filter((s) => s.group), { group: "" }));
      case "copy-styles":
        return act(styles.seen !== null, copyStyles);
      case "paste-styles":
        return act(canStyle && look !== null && styles.seen !== null, () => styles.set(look!, true));
      case "find":
        return act(true, () => setFinding((o) => !o));
      case "rulers":
        return act(true, () => setRulers((o) => !o));
      case "grid":
        if (!columns && design.grid === undefined) {
          if (!own) return false;
          void edits.edit([{ do: "grid", grid: FIRST_GRID }]);
          setColumnsOpen(true);
        }
        return act(true, () => setColumns((o) => !o));
      case "arrange":
        return act(own, () => void edits.edit([{ do: "arrange", page: page.id }]).then(canvas.fit));
      // After the moves on their way: one the page shows and is not told yet is the last.
      case "undo":
      case "redo":
        return act(own, () => void (ordering.current = ordering.current.then(() => goBack(action === "undo" ? edits.undo : edits.redo)).catch(() => undefined)));
      case "help":
        return act(true, () => openKeyboardShortcuts("Design"));
      case "leave":
        if (tools.sticky !== null) tools.setSticky(null);
        else if (tools.spot !== null) tools.setSpot(null);
        else if (tools.mode !== "move") tools.setMode("move");
        else if (takenAll.length > 0) tools.setTaken([]);
        else return false;
        return true;
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    const at = e.target instanceof HTMLElement ? e.target : null;
    if (at === null || !e.currentTarget.contains(at)) return;
    // An empty request box keeps only the letters that begin a request.
    const empty = at.matches("[data-canvas-keys]");
    if (empty ? !passesBox(e) : at.matches("input, textarea, select, [contenteditable]")) return;
    const onCanvas = empty || at.dataset["testid"] === "design-canvas";
    if (grouping.current !== null) return e.preventDefault();
    const arrow = ARROWS[e.key];
    if (arrow !== undefined && onCanvas && (modOnly(e) || (!e.metaKey && !e.ctrlKey)) && !e.altKey) {
      const by = e.shiftKey ? NUDGE.many : NUDGE.one;
      const [dx, dy] = [arrow[0] * by, arrow[1] * by];
      const moved = free.filter((s) => s.hidden !== true);
      if (elements.length > 0) {
        // Moved in its line just now and not read again yet: it goes on in it.
        if (canStyle && styles.seen === null && !modHeld(e) && elements.length === 1 && lately.current?.line === true && sameElement(lately.current.to, elements[0]!)) order(elements[0]!, arrow[0] + arrow[1], false, true);
        if (!canStyle || styles.seen === null) return e.preventDefault();
        if (modHeld(e)) {
          styles.set(styles.seen.map((s): Readonly<Record<string, string>> => (s.inside ? {} : { ...placedAt(s, { ...s.full, width: Math.max(1, s.full.width + dx), height: Math.max(1, s.full.height + dy) }), "box-sizing": "border-box", ...(s.shown["display"] === "inline" ? { display: "inline-block" } : {}), ...(dx === 0 ? { height: `${Math.max(1, Math.round(s.full.height + dy))}px` } : { width: `${Math.max(1, Math.round(s.full.width + dx))}px` }) })), false);
        } else if (loose) styles.set(styles.seen.map((s): Readonly<Record<string, string>> => (s.inside ? {} : { translate: translated(s.shown["translate"] ?? "", dx, dy) })), false);
        else if (elements.length === 1) order(elements[0]!, arrow[0] + arrow[1], false, true);
      } else if (moved.length === 0 || old) canvas.change((v) => ({ ...v, x: v.x - arrow[0] * ARROW_STEP, y: v.y - arrow[1] * ARROW_STEP }));
      else {
        canvas.change((v) => v);
        void edits.edit(
          moved.map((s) => {
            if (!modHeld(e)) return { do: "screen", screen: s.id, x: s.x + dx, y: s.y + dy };
            const { width, height } = resized(s, "se", dx, dy, { keep: false, centre: false }, DESIGN_SIZE);
            return { do: "screen", screen: s.id, width, height };
          }),
        );
      }
    } else {
      const action = designAction(e, onCanvas);
      if (action === null || !run(action)) return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  /** Where someone is: their page, and the screens they took there. */
  const goToPeer = (p: DesignPeer): void => {
    const screens = design.screens.filter((s) => p.screens.includes(s.id));
    const on = p.at?.page ?? (screens[0] === undefined ? undefined : pageOf(design, screens[0]));
    if (on === undefined) return;
    if (on !== page.id) turnTo(on);
    else if (screens[0] !== undefined) toScreen(screens[0]);
    else if (p.at !== null) canvas.show({ x: p.at.x - AROUND / 2, y: p.at.y - AROUND / 2, width: AROUND, height: AROUND });
  };
  type Menu = (typeof MENUS)[keyof typeof MENUS];
  /** Files are made by the Mac that holds the design. */
  const exportMenu = (of: ExportOf, one: boolean, M: Menu): ReactNode => remote ? null : (
    <M.Sub>
      <M.SubTrigger>Export</M.SubTrigger>
      <M.SubContent>
        {(["png", "svg", "html"] as const).map((as: ExportKind) => (
          <M.Item key={as} data-testid={`design-export-${as}`} onSelect={() => void saveExport(of, as)}>
            {EXPORT_NAMES[as]}
          </M.Item>
        ))}
        {!one ? null : (
          <>
            <M.Separator />
            {(["png", "svg", "html"] as const).map((as) => (
              <M.Item key={as} data-testid={`design-copy-${as}`} onSelect={() => void copyExport(of, as)}>
                Copy as {EXPORT_NAMES[as]}
              </M.Item>
            ))}
          </>
        )}
      </M.SubContent>
    </M.Sub>
  );
  const cutAndPaste = (M: Menu, can: boolean): ReactNode => (
    <>
      <M.Item data-testid="design-copy" shortcut={["⌘", "C"]} onSelect={() => copy(false)}>
        Copy
      </M.Item>
      <M.Item disabled={!can} shortcut={["⌘", "X"]} onSelect={() => copy(true)}>
        Cut
      </M.Item>
      <M.Item data-testid="design-paste" disabled={old || clipNow() === null} shortcut={["⌘", "V"]} onSelect={paste}>
        Paste
      </M.Item>
      <M.Separator />
    </>
  );
  const alignMenu = (M: Menu): ReactNode => (
    <M.Sub>
      <M.SubTrigger>Align</M.SubTrigger>
      <M.SubContent>
        {DESIGN_ALIGNS.map((how) => (
          <M.Item key={how} data-testid={`design-align-${how}`} shortcut={DESIGN_KEYS.find((k) => k.action === `align-${how}`)!.shown!} onSelect={() => align(how)}>
            {ALIGN_NAMES[how]}
          </M.Item>
        ))}
      </M.SubContent>
    </M.Sub>
  );
  const elementMenu = (M: Menu): ReactNode => (
    <>
      {cutAndPaste(M, canStyle)}
      {stack.length < 2 ? null : (
        <M.Sub>
          <M.SubTrigger data-testid="design-stack">Select layer</M.SubTrigger>
          <M.SubContent>
            {stack.map((t, i) => (
              <M.Item key={i} onPointerEnter={() => setPointed({ screenId: t.screenId, box: t.box })} onPointerLeave={() => setPointed(null)} onSelect={() => (setPointed(null), take([t]))}>
                {t.name}
              </M.Item>
            ))}
          </M.SubContent>
        </M.Sub>
      )}
      {elements.length !== 1 ? null : (
        <>
          <M.Item disabled={!canStyle} shortcut={["⌘", "]"]} onSelect={() => run("forward")}>
            One place on
          </M.Item>
          <M.Item disabled={!canStyle} shortcut={["⌘", "["]} onSelect={() => run("backward")}>
            One place back
          </M.Item>
          {hasWords(elements[0]!.target) ? (
            <M.Item disabled={!canStyle} data-testid="design-edit-text" shortcut={["↵"]} onSelect={() => tools.write(elements[0]!)}>
              Edit text
            </M.Item>
          ) : null}
        </>
      )}
      {elements.length > 1 ? (
        <M.Item disabled={!canStyle} data-testid="design-group" shortcut={["⌘", "G"]} onSelect={() => run("group")}>
          Group
        </M.Item>
      ) : isGroup ? (
        <M.Item disabled={!canStyle} data-testid="design-ungroup" shortcut={["⇧", "⌘", "G"]} onSelect={() => run("ungroup")}>
          Ungroup
        </M.Item>
      ) : null}
      {loose ? alignMenu(M) : null}
      <M.Separator />
      <M.Item disabled={styles.seen === null} onSelect={copyStyles}>
        Copy styles
      </M.Item>
      <M.Item disabled={!canStyle || look === null || styles.seen === null} onSelect={() => run("paste-styles")}>
        Paste styles
      </M.Item>
      <M.Item disabled={styles.seen === null} data-testid="design-copy-css" onSelect={() => void navigator.clipboard?.writeText(cssText(styles.seen![0]!.shown)).then(() => pushNoticeToast("Copied the CSS."), () => pushNoticeToast("Couldn't copy it."))}>
        Copy CSS
      </M.Item>
      {elements.length !== 1 ? null : exportMenu({ id: artifact.id, version, screens: [elements[0]!.screenId], selector: selectors[0]! }, true, M)}
      <M.Separator />
      <M.Item disabled={!canStyle} onSelect={() => onElements("duplicate-element")}>
        Duplicate
      </M.Item>
      <M.Item variant="destructive" disabled={!canStyle} data-testid="design-element-remove" onSelect={() => onElements("remove-element")}>
        Remove
      </M.Item>
    </>
  );
  /** For several screens at once. */
  const manyMenu = (M: Menu): ReactNode => {
    const pictured = takenAll.filter((s) => s.rev !== null);
    return (
      <>
        {cutAndPaste(M, free.length > 0)}
        <M.Item disabled={free.length < 2} data-testid="design-group" onSelect={() => run("group")}>
          Group
        </M.Item>
        <M.Item disabled={!free.some((s) => s.group)} data-testid="design-ungroup" onSelect={() => run("ungroup")}>
          Ungroup
        </M.Item>
        {alignMenu(M)}
        <M.Separator />
        {pictured.length === 0 ? null : exportMenu({ id: artifact.id, version, screens: pictured.map((s) => s.id) }, false, M)}
        <M.Item onSelect={() => run("duplicate")}>Duplicate</M.Item>
        <M.Item onSelect={() => run("lock")}>{free.length > 0 ? "Lock" : "Unlock"}</M.Item>
        <M.Item disabled={free.length === 0} onSelect={() => run("hide")}>
          Hide
        </M.Item>
        <M.Separator />
        <M.Item variant="destructive" disabled={free.length === 0} onSelect={() => run("remove")}>
          Remove
        </M.Item>
      </>
    );
  };
  /** The same actions in the canvas's right-click menu and a layer's own. */
  const screenMenu = (s: GrantedScreen, M: Menu): ReactNode => (
    <>
      <M.Item disabled={s.rev === null || s.hidden === true} onSelect={() => play(s.id)}>
        Play from here
      </M.Item>
      {s.rev === null ? null : exportMenu({ id: artifact.id, version, screens: [s.id] }, true, M)}
      <M.Separator />
      <M.Item disabled={s.locked === true} onSelect={() => tools.setNaming(s.id)}>
        Rename
      </M.Item>
      <M.Item onSelect={() => duplicateScreens([{ do: "duplicate", screen: s.id }])}>Duplicate</M.Item>
      <M.Item data-testid="design-screen-lock" onSelect={() => lock([s])}>
        {s.locked === true ? "Unlock" : "Lock"}
      </M.Item>
      {s.group ? (
        <M.Item disabled={s.locked === true} onSelect={() => setAll([s], { group: "" })}>
          Take out of {s.group}
        </M.Item>
      ) : null}
      {pages.length < 2 || s.locked === true ? null : (
        <M.Sub>
          <M.SubTrigger>Move to page</M.SubTrigger>
          <M.SubContent>
            {pages
              .filter((p) => p.id !== page.id)
              .map((p) => (
                <M.Item key={p.id} onSelect={() => void edits.edit([{ do: "screen", screen: s.id, page: p.id }])}>
                  {p.name}
                </M.Item>
              ))}
          </M.SubContent>
        </M.Sub>
      )}
      <M.Item disabled={s.locked === true} onSelect={() => hideScreen(s)}>
        {s.hidden === true ? "Show" : "Hide"}
      </M.Item>
      <M.Separator />
      <M.Item variant="destructive" disabled={s.locked === true} onSelect={() => setRemoving({ screens: [s] })}>
        Remove
      </M.Item>
    </>
  );

  const pageMenu = (
    <div className="absolute top-3 left-3 flex max-w-9/10" style={rulers ? { marginTop: RULER, marginLeft: RULER } : undefined}>
      {namingPage !== null ? (
        <NameBox
          name={namingPage === "new" ? "" : page.name}
          label="Page name"
          className="h-7 w-44"
          onDone={(name) => {
            const naming = namingPage;
            setNamingPage(null);
            if (name === null) return;
            if (naming === "this") void edits.edit([{ do: "page", page: page.id, name }]);
            else {
              before.current = new Set(pages.map((p) => p.id));
              void edits.edit([{ do: "page", name }]);
            }
          }}
        />
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="secondary" size="xs" data-testid="design-page" className="max-w-52 border border-menu-border bg-menu-bg shadow-menu">
              <span className="truncate">{page.name}</span>
              <Icon name="chevronDown" size="sm" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DropdownMenuRadioGroup value={page.id} onValueChange={turnTo}>
              {pages.map((p) => (
                <DropdownMenuRadioItem key={p.id} value={p.id} data-testid="design-page-item" meta={String(design.screens.filter((s) => pageOf(design, s) === p.id).length)}>
                  {p.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {old ? null : (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem data-testid="design-page-new" onSelect={() => setNamingPage("new")}>
                  New page
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setNamingPage("this")}>
                  Rename this page
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => run("arrange")}>Tidy up</DropdownMenuItem>
                <DropdownMenuItem variant="destructive" disabled={pages.length < 2} onSelect={() => setRemoving({ page: page.id })}>
                  Remove this page
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
  const more = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="More tools" data-testid="design-more" className="shrink-0 rounded-lg">
          <Icon name="more" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-60" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DropdownMenuItem data-testid="design-find-open" shortcut={["⌘", "F"]} onSelect={() => setFinding(true)}>
          Find and replace
        </DropdownMenuItem>
        {remote ? null : <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="design-system-menu">Design system</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60">
            <DesignSystemItems artifact={artifact} design={design} old={old} edits={edits} onOpen={onOpen} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={panel} onCheckedChange={() => run("properties")}>
          Properties
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem data-testid="design-rulers" checked={rulers} onCheckedChange={() => run("rulers")}>
          Rulers and guides
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem data-testid="design-grid" checked={columns} disabled={old && design.grid === undefined} onCheckedChange={() => run("grid")}>
          Column grid
        </DropdownMenuCheckboxItem>
        {design.grid === undefined || old ? null : <DropdownMenuItem onSelect={() => (setColumns(true), setColumnsOpen(true))}>Change the columns</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={old || shown.length === 0} onSelect={() => run("select-all")}>
          Take every screen
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => run("help")}>Keyboard shortcuts</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const bar = (
    <div role="toolbar" aria-label="Canvas tools" className={TOOL_BAR}>
      {old ? null : (
        <>
          <span className="hidden @md/design:contents">
            <Tool action="move" label="Move" icon="cursor" on={tools.mode === "move"} testId="design-mode-move" onClick={() => tools.setMode("move")} />
          </span>
          <span className="hidden @md/design:contents">
            <Tool action="hand" label="Hand" icon="ask" on={tools.mode === "hand"} testId="design-mode-hand" onClick={() => mode("hand")} />
          </span>
          <Tool action="select" label="Select" icon="select" on={tools.mode === "select"} testId="design-mode-select" onClick={() => mode("select")} />
          {remote ? null : <Tool action="comment" label="Comment" icon="chatCircle" on={tools.mode === "comment"} testId="design-mode-comment" onClick={() => mode("comment")} />}
          {remote ? null : <Tool action="note" label="Note" icon="shapeNote" on={tools.mode === "note"} testId="design-mode-note" onClick={() => mode("note")} />}
          <ToolDivider />
        </>
      )}
      <Tool action="layers" label="Layers" icon="layers" on={layers} testId="design-layers-toggle" onClick={() => run("layers")} />
      <Tool action="tweaks" label="Tweaks" icon="tweaks" on={tweaking} testId="design-tweaks-toggle" onClick={() => run("tweaks")} />
      <span className="hidden @md/design:contents">
        <Tool action="properties" label="Properties" icon="properties" on={panel} testId="design-properties-toggle" onClick={() => run("properties")} />
      </span>
      <ToolDivider />
      <span className="hidden @md/design:contents">
        <Tool action="zoom-out" label="Zoom out" icon="minus" testId="design-zoom-out" onClick={() => canvas.zoom(-1)} />
      </span>
      <button type="button" aria-label="Fit the page" title={`Fit the page (${keyOf("fit")})`} data-testid="design-zoom" onClick={canvas.fit} className="h-8 w-12 shrink-0 rounded-lg text-ui-sm text-text-muted tabular-nums outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
        {canvas.view === null ? "" : `${Math.round(canvas.view.scale * 100)}%`}
      </button>
      <span className="hidden @md/design:contents">
        <Tool action="zoom-in" label="Zoom in" icon="add" testId="design-zoom-in" onClick={() => canvas.zoom(1)} />
      </span>
      <ToolDivider />
      <Button type="button" variant="ghost" size="sm" data-testid="design-play-open" disabled={flow.length === 0} title={`Play (${keyOf("play")})`} onClick={() => play()} className="h-8 gap-1.5 rounded-lg px-2.5">
        <Icon name="play" />
        Play
      </Button>
      {more}
    </div>
  );

  return (
    <div ref={body} data-design-keys={canStyle ? "text" : !old && takenAll.length > 0 ? "" : undefined} onKeyDown={onKeyDown} onPaste={onPaste} className="relative flex min-h-0 flex-1 flex-col @3xl/design:flex-row">
      {layers ? (
        <LayersPanel
          screens={there}
          taken={tools.spot === null ? tools.taken : [tools.spot.screenId, ...elements.map((t) => t.screenId)]}
          elements={elements}
          naming={tools.naming}
          onName={(id, name) => {
            tools.setNaming(null);
            if (name !== null) void edits.edit([{ do: "screen", screen: id, name }]);
          }}
          hidden={hidden}
          onClose={() => (setLayers(false), setPointed(null))}
          actions={{
            frames,
            menu: old ? null : (s) => screenMenu(s, MENUS.dropdown),
            onTakeScreen: (id, how) => {
              tools.setSpot(null);
              if (how === "range") {
                const [a, b] = [there.findIndex((s) => s.id === tools.taken.at(-1)), there.findIndex((s) => s.id === id)];
                const line = a === -1 ? [id] : there.slice(Math.min(a, b), Math.max(a, b) + 1).map((s) => s.id);
                // The one it began at stays the last: the next range is from there too.
                return tools.setTaken([...new Set([...tools.taken, ...line])].sort((x, y) => Number(x === tools.taken.at(-1)) - Number(y === tools.taken.at(-1))));
              }
              const ids = withGroups(there, [id]);
              if (how === "only") tools.setTaken(ids);
              else tools.setTaken(tools.taken.includes(id) ? tools.taken.filter((t) => !ids.includes(t)) : [...tools.taken, ...ids]);
            },
            onTake: (s, l, how, layers) => {
              if (old || l.target.selector === "") return;
              const one = takenOf(s.id, l);
              const from = elements[0] === undefined || elements[0].screenId !== s.id ? -1 : layers.findIndex((o) => o.target.selector === selectors[0]);
              let next: readonly Taken[] = [one];
              if (how === "toggle") next = elements.some((t) => sameElement(t, one)) ? elements.filter((t) => !sameElement(t, one)) : [...elements, one];
              else if (how === "range" && from !== -1) {
                const to = layers.indexOf(l);
                const line = layers.slice(Math.min(from, to), Math.max(from, to) + 1).map((o) => takenOf(s.id, o)).filter((t) => t.target.selector !== "");
                next = (to < from ? line.reverse() : line).slice(0, TAKEN_MAX);
              }
              if (next.length === 0) return tools.setSpot(null);
              take(next);
            },
            onPoint: setPointed,
            onHideScreen: hideScreen,
            onLockScreen: (s) => lock([s]),
            onHide: (id, selector) => setHidden((all) => ({ ...all, [id]: all[id]?.includes(selector) === true ? all[id].filter((s) => s !== selector) : [...(all[id] ?? []), selector] })),
          }}
        />
      ) : null}
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={old}>
          <div
            className="relative flex min-h-0 min-w-0 flex-1"
            onPointerMove={onPointer}
            onContextMenu={(e) => {
              const { view } = canvas;
              setStack([]);
              if (tools.mode !== "select" || view === null) return;
              const box = e.currentTarget.getBoundingClientRect();
              const found = screenAt(shown, view, { x: e.clientX - box.left, y: e.clientY - box.top });
              if (found !== null) void askStack(frames.current.get(found.screen.id), found.screen, found.point).then((all) => setStack((all ?? []).filter((l) => l.target.selector !== "").map((l) => ({ ...takenOf(found.screen.id, l), name: l.name }))));
            }}
            onPointerLeave={() => {
              pointer.current = null;
              tellPeers();
            }}
          >
            <DesignCanvas artifact={artifact} newest={!old} screens={shown} tweaks={values} canvas={canvas} tools={old ? null : tools} edits={edits} notes={notes} frames={frames} hidden={hidden} pointed={pointed} styles={styles} canStyle={canStyle} onDuplicate={duplicateScreens} onOrder={(one, by, again) => order(one, by, again)} guides={design.guides.filter((g) => g.page === page.id)} grid={columns ? (design.grid ?? null) : null} rulers={rulers} page={page.id} onDrawn={onDrawn} stickies={(through) => canvas.view === null ? null : <Stickies through={through} key={page.id} stickies={stickies} page={page.id} view={canvas.view} tools={old || remote ? null : tools} edits={edits} />}>
              <PeerMarks peers={peers} nameOf={nameOfPeer} page={page.id} screens={shown} view={canvas.view} />
              <PeerList peers={peers} nameOf={nameOfPeer} onGo={goToPeer} />
              {pageMenu}
              {tweaking ? (
                <TweaksPanel
                  tweaks={tweaks}
                  disabled={old}
                  onSet={set}
                  onReset={() => void edits.edit(design.tweaks.filter((t) => t.value !== t.initial).map((t) => ({ do: "set-tweak", tweak: t.id, value: t.initial })))}
                  onClose={() => setTweaking(false)}
                />
              ) : null}
              {columnsOpen && columns && design.grid !== undefined ? (
                <ColumnsPanel
                  grid={design.grid}
                  disabled={old}
                  onSet={(grid) => {
                    void edits.edit([{ do: "grid", grid }]);
                    if (grid === null) setColumns(false);
                  }}
                  onClose={() => setColumnsOpen(false)}
                />
              ) : null}
              {finding ? (
                <FindPanel
                  artifact={artifact}
                  version={version}
                  old={old}
                  edits={edits}
                  onScreen={goTo}
                  onClose={() => {
                    setFinding(false);
                    focusCanvas();
                  }}
                />
              ) : null}
              {bar}
            </DesignCanvas>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
          {tools.mode === "select" && selectors.length > 0 ? (
            elementMenu(MENUS.context)
          ) : takenAll.length > 1 ? (
            manyMenu(MENUS.context)
          ) : taken !== null ? (
            <>
              {cutAndPaste(MENUS.context, taken.locked !== true)}
              {screenMenu(taken, MENUS.context)}
            </>
          ) : (
            <>
              <ContextMenuItem disabled={flow.length === 0} onSelect={() => play()}>
                Play
              </ContextMenuItem>
              <ContextMenuItem disabled={clipNow() === null} shortcut={["⌘", "V"]} onSelect={paste}>
                Paste
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => run("fit")}>Fit the page</ContextMenuItem>
              <ContextMenuItem onSelect={() => run("arrange")}>Tidy up</ContextMenuItem>
              <ContextMenuItem onSelect={() => run("help")}>Keyboard shortcuts</ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {panel && tools.mode !== "comment" ? (
        <PropertiesPanel
          within={within}
          screens={takenAll}
          name={elements[0]?.target.label || (elements[0]?.target.kind === "area" ? "Group" : (elements[0]?.target.kind ?? ""))}
          count={tools.mode === "select" ? selectors.length : 0}
          styles={styles}
          colors={colors}
          old={old}
          edits={edits}
          menu={old ? null : selectors.length > 0 ? elementMenu(MENUS.dropdown) : takenAll.length > 1 ? manyMenu(MENUS.dropdown) : taken !== null ? screenMenu(taken, MENUS.dropdown) : null}
          onUnlock={(screens) => setAll(screens.filter((s) => s.locked === true), { locked: false })}
          onClose={() => setPanel(false)}
        />
      ) : null}
      {tools.mode === "comment" && !old && notes !== null ? <CommentsPanel artifact={artifact} notes={notes} selected={tools.comment} onSelect={tools.openComment} onVersion={onVersion} /> : null}
      {playing === null ? null : (
        <DesignPlay
          title={artifact.title}
          screens={flow}
          start={playing}
          tweaks={values}
          onClose={() => {
            setPlaying(null);
            window.setTimeout(focusCanvas, 0);
          }}
        />
      )}
      {removing === null ? null : <RemoveDialog removing={removing} page={page.name} screens={there.length} onClose={() => setRemoving(null)} onRemove={() => void edits.edit("screens" in removing ? removing.screens.map((s) => ({ do: "remove", screen: s.id })) : [{ do: "remove-page", page: removing.page }])} />}
    </div>
  );
}

function RemoveDialog({ removing, page, screens, onRemove, onClose }: { removing: { readonly screens: readonly GrantedScreen[] } | { readonly page: string }; page: string; screens: number; onRemove: () => void; onClose: () => void }) {
  const many = "screens" in removing && removing.screens.length > 1;
  const what = "screens" in removing ? (many ? `${removing.screens.length} screens` : removing.screens[0]!.name) : page;
  return (
    <ConfirmDialog
      open
      danger
      title={`Remove ${what}?`}
      description={many ? "The versions before this one keep them." : "screens" in removing || screens === 0 ? "The versions before this one keep it." : `Its ${screens === 1 ? "screen goes" : `${screens} screens go`} with it. The versions before this one keep them.`}
      confirmLabel="Remove"
      onConfirm={() => {
        onRemove();
        onClose();
      }}
      onCancel={onClose}
    />
  );
}

const MENUS = {
  dropdown: { Item: DropdownMenuItem, Separator: DropdownMenuSeparator, Sub: DropdownMenuSub, SubTrigger: DropdownMenuSubTrigger, SubContent: DropdownMenuSubContent },
  context: { Item: ContextMenuItem, Separator: ContextMenuSeparator, Sub: ContextMenuSub, SubTrigger: ContextMenuSubTrigger, SubContent: ContextMenuSubContent },
} as const;
