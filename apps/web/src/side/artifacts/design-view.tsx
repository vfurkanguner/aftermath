import { alignScreens, type Artifact, DESIGN_ALIGNS, type DesignAlign, type DesignComments, type DesignEdit, type DesignPeer, type DesignPoint, designValues, type ExportKind, type GrantedDesign, type GrantedScreen, newGroup, pageOf, pagesOf, withGroups } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { pushNoticeToast } from "@/board/toast-store";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { TOOL_BAR, ToolButton, ToolDivider } from "./canvas-tools";
import { actualSize, type Box } from "./canvas-view";
import { type DesignMode, DesignCanvas, NameBox, pickedIn, useCanvas, useDesignTools } from "./design-canvas";
import { ColumnsPanel, FIRST_GRID } from "./design-columns";
import type { DesignEdits } from "./design-edits";
import { copyExport, EXPORT_NAMES, type ExportOf, saveExport } from "./design-export";
import { FindPanel } from "./design-find";
import { RULER } from "./design-guides";
import { DESIGN_KEYS, type DesignAction, designAction } from "./design-keys";
import { LayersPanel } from "./design-layers";
import { type DesignLive } from "./design-live";
import { CommentsPanel, useAgentLabel } from "./design-notes";
import { PeerList, PeerMarks, peerName } from "./design-peers";
import { DesignPlay } from "./design-play";
import { cssText, hexOf, lookOf } from "./design-properties";
import { PropertiesPanel, useElementStyles } from "./design-properties-panel";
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
/** The last in the page first, so a removal leaves the paths before it right; none inside another. */
const fromTheEnd = (selectors: readonly string[]): string[] => selectors.filter((s) => !selectors.some((o) => s.startsWith(`${o} > `))).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));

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
  const canvas = useCanvas(shown, page.id);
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
  const flow = shown.filter((s) => s.rev !== null);
  const takenAll = there.filter((s) => tools.taken.includes(s.id));
  const taken = takenAll.length === 1 ? takenAll[0]! : null;
  const free = takenAll.filter((s) => s.locked !== true);
  const values = useMemo(() => designValues({ ...design, tweaks }), [design, tweaks]);
  const colors = useMemo(() => values.flatMap((t) => (hexOf(t.value) === null ? [] : [{ id: t.id, value: t.value }])), [values]);
  const elements = pickedIn(tools.spot);
  const selectors = elements.map((p) => p.target.selector).filter((s) => s !== "");
  const within = design.screens.find((s) => s.id === tools.spot?.screenId) ?? null;
  const styles = useElementStyles(frames, within, selectors, drawn, edits);
  const canStyle = !old && within !== null && within.locked !== true && selectors.length > 0;
  const remote = isRemoteWindow();
  const labelOf = useAgentLabel();
  const selfIsOwner = useIsHostOwner();
  const nameOfPeer = (p: DesignPeer): string => peerName(p, selfIsOwner, labelOf);
  const peers = old ? [] : live.peers;
  const pointer = useRef<DesignPoint | null>(null);
  const takenHere = (tools.spot === null ? tools.taken : [tools.spot.screenId]).join(" ");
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

  // A comment opened from the list may be on another page.
  const commented = notes?.comments.find((c) => c.id === tools.comment)?.screenId;
  useEffect(() => {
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
    if (within === null) return;
    void edits.edit(fromTheEnd(selectors).map((selector) => ({ do: act, screen: within.id, selector })));
    if (act === "remove-element") tools.setSpot(null);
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
      case "select":
      case "comment":
        return act(own && !(remote && action === "comment"), () => mode(action));
      case "layers":
        return act(true, () => setLayers((o) => !o));
      case "tweaks":
        return act(true, () => setTweaking((o) => !o));
      case "fit":
        return act(true, canvas.fit);
      case "actual-size":
        return act(canvas.size !== null, () => canvas.change((v) => actualSize(v, canvas.size!)));
      case "zoom-to-screen":
        return act(shown.length > 0, () => toScreen(shown.find((s) => s.id === tools.screen) ?? shown[0]!));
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
        return act(own && takenAll.length > 0, () => void edits.edit(takenAll.map((s) => ({ do: "duplicate", screen: s.id }))));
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
        return act(own && shown.length > 0, () => {
          tools.setMode("move");
          tools.setTaken(shown.map((s) => s.id));
        });
      case "group":
        return act(own && free.length > 1, () => setAll(free, { group: newGroup(design.screens) }));
      case "ungroup":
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
      case "undo":
        return act(own, edits.undo);
      case "redo":
        return act(own, edits.redo);
      case "help":
        return act(true, () => openKeyboardShortcuts("Design"));
      case "leave":
        if (tools.spot !== null) tools.setSpot(null);
        else if (tools.mode !== "move") tools.setMode("move");
        else if (takenAll.length > 0) tools.setTaken([]);
        else return false;
        return true;
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    const at = e.target instanceof HTMLElement ? e.target : null;
    if (at === null || !e.currentTarget.contains(at) || at.matches("input, textarea, select, [contenteditable]")) return;
    const onCanvas = at.dataset["testid"] === "design-canvas";
    const arrow = ARROWS[e.key];
    if (arrow !== undefined && onCanvas && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const moved = free.filter((s) => s.hidden !== true);
      if (moved.length === 0 || old) canvas.change((v) => ({ ...v, x: v.x - arrow[0] * ARROW_STEP, y: v.y - arrow[1] * ARROW_STEP }));
      else {
        const by = e.shiftKey ? NUDGE.many : NUDGE.one;
        canvas.change((v) => v);
        void edits.edit(moved.map((s) => ({ do: "screen", screen: s.id, x: s.x + arrow[0] * by, y: s.y + arrow[1] * by })));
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
  const elementMenu = (M: Menu): ReactNode => (
    <>
      <M.Item disabled={styles.seen === null} onSelect={copyStyles}>
        Copy styles
      </M.Item>
      <M.Item disabled={!canStyle || look === null || styles.seen === null} onSelect={() => run("paste-styles")}>
        Paste styles
      </M.Item>
      <M.Item disabled={styles.seen === null} data-testid="design-copy-css" onSelect={() => void navigator.clipboard?.writeText(cssText(styles.seen![0]!.shown)).then(() => pushNoticeToast("Copied the CSS."), () => pushNoticeToast("Couldn't copy it."))}>
        Copy CSS
      </M.Item>
      {within === null || selectors.length !== 1 ? null : exportMenu({ id: artifact.id, version, screens: [within.id], selector: selectors[0]! }, true, M)}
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
        <M.Item disabled={free.length < 2} data-testid="design-group" onSelect={() => run("group")}>
          Group
        </M.Item>
        <M.Item disabled={!free.some((s) => s.group)} data-testid="design-ungroup" onSelect={() => run("ungroup")}>
          Ungroup
        </M.Item>
        <M.Sub>
          <M.SubTrigger>Align</M.SubTrigger>
          <M.SubContent>
            {DESIGN_ALIGNS.map((how) => (
              <M.Item
                key={how}
                data-testid={`design-align-${how}`}
                onSelect={() => {
                  const moves = alignScreens(takenAll, how);
                  if (moves.length > 0) void edits.edit(moves);
                }}
              >
                {ALIGN_NAMES[how]}
              </M.Item>
            ))}
          </M.SubContent>
        </M.Sub>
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
      <M.Item onSelect={() => void edits.edit([{ do: "duplicate", screen: s.id }])}>Duplicate</M.Item>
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
          <Tool action="select" label="Select" icon="select" on={tools.mode === "select"} testId="design-mode-select" onClick={() => mode("select")} />
          {remote ? null : <Tool action="comment" label="Comment" icon="chatCircle" on={tools.mode === "comment"} testId="design-mode-comment" onClick={() => mode("comment")} />}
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
    <div ref={body} onKeyDown={onKeyDown} className="relative flex min-h-0 flex-1 flex-col @3xl/design:flex-row">
      {layers ? (
        <LayersPanel
          screens={there}
          taken={tools.spot === null ? tools.taken : [tools.spot.screenId]}
          selectors={selectors}
          naming={tools.naming}
          onName={(id, name) => {
            tools.setNaming(null);
            if (name !== null) void edits.edit([{ do: "screen", screen: id, name }]);
          }}
          hidden={hidden}
          onClose={() => setLayers(false)}
          actions={{
            frames,
            menu: old ? null : (s) => screenMenu(s, MENUS.dropdown),
            onTakeScreen: (id, also) => {
              tools.setSpot(null);
              const ids = withGroups(there, [id]);
              if (!also) tools.setTaken(ids);
              else tools.setTaken(tools.taken.includes(id) ? tools.taken.filter((t) => !ids.includes(t)) : [...tools.taken, ...ids]);
            },
            onTake: (s, l, also) => {
              if (old) return;
              const { spot } = tools;
              if (also && spot?.screenId === s.id && spot.picked !== null && l.target.selector !== "" && !selectors.includes(l.target.selector)) return tools.setSpot({ ...spot, more: [...(spot.more ?? []), l] });
              tools.setMode("select");
              tools.setScreen(s.id);
              tools.setSpot({ screenId: s.id, point: { x: l.box.x + l.box.width / 2, y: l.box.y + l.box.height / 2 }, picked: l });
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
            onPointerLeave={() => {
              pointer.current = null;
              tellPeers();
            }}
          >
            <DesignCanvas artifact={artifact} newest={!old} screens={shown} tweaks={values} canvas={canvas} tools={old ? null : tools} edits={edits} notes={notes} frames={frames} hidden={hidden} pointed={layers ? pointed : null} boxes={styles.seen?.map((s) => s.box) ?? null} guides={design.guides.filter((g) => g.page === page.id)} grid={columns ? (design.grid ?? null) : null} rulers={rulers} page={page.id} onDrawn={onDrawn}>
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
            screenMenu(taken, MENUS.context)
          ) : (
            <>
              <ContextMenuItem disabled={flow.length === 0} onSelect={() => play()}>
                Play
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
          screen={within}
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
