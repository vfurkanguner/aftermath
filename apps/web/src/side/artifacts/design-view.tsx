import { type Artifact, type DesignComments, type DesignEdit, type GrantedDesign, type GrantedScreen, pageOf, pagesOf } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { actualSize, type Box } from "./canvas-view";
import { type DesignMode, DesignCanvas, NameBox, useCanvas, useDesignTools } from "./design-canvas";
import type { DesignEdits } from "./design-edits";
import { DESIGN_KEYS, type DesignAction, designAction } from "./design-keys";
import { LayersPanel } from "./design-layers";
import { CommentsPanel } from "./design-notes";
import { DesignPlay } from "./design-play";
import { TweaksPanel } from "./design-tweaks";

/*
 * A design in the side panel: its canvas, page by page, the tools over it (move, select, comment,
 * layers, tweaks, zoom, play), and their keys. What the owner changes here is stored at once, with
 * no agent; an earlier version is only looked at and played.
 */

const ARROW_STEP = 60;
const NUDGE = { one: 1, many: 10 } as const;
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** A slider's value is stored once it rests. */
const REST_MS = 300;
const keyOf = (action: DesignAction): string => {
  const k = DESIGN_KEYS.find((one) => one.action === action)!;
  return (k.shown ?? [k.keys[0].toUpperCase()]).join("");
};

function Tool({ action, label, icon, on, testId, onClick }: { action: DesignAction; label: string; icon: IconName; on?: boolean; testId: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      {...(on === undefined ? {} : { "aria-pressed": on, "data-state": on ? "on" : "off" })}
      title={`${label} (${keyOf(action)})`}
      data-testid={testId}
      onClick={onClick}
      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring data-[state=on]:bg-surface-2 data-[state=on]:text-text"
    >
      <Icon name={icon} />
    </button>
  );
}
const Divider = () => <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />;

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
  old,
  notes,
  onVersion,
}: {
  artifact: Artifact;
  design: GrantedDesign;
  edits: DesignEdits;
  /** An earlier version. */
  old: boolean;
  notes: DesignComments | null;
  onVersion: (version: number) => void;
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
  const [removing, setRemoving] = useState<{ readonly screen: GrantedScreen } | { readonly page: string } | null>(null);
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
  const taken = there.find((s) => s.id === tools.screen) ?? null;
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
    const at = shown.findIndex((s) => s.id === tools.screen);
    const next = shown[at === -1 ? (by === 1 ? 0 : shown.length - 1) : (at + by + shown.length) % shown.length]!;
    tools.setScreen(next.id);
    toScreen(next);
  };
  const hideScreen = (s: GrantedScreen): void => void edits.edit([{ do: "screen", screen: s.id, hidden: s.hidden !== true }]);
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
        return act(own, () => mode(action));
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
        return act(own && taken !== null, () => tools.setNaming(taken!.id));
      case "duplicate":
        return act(own && taken !== null, () => void edits.edit([{ do: "duplicate", screen: taken!.id }]));
      case "hide":
        return act(own && taken !== null, () => hideScreen(taken!));
      case "remove":
        return act(own && taken !== null, () => setRemoving({ screen: taken! }));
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
        else if (taken !== null) tools.setScreen(null);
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
      if (taken === null || taken.hidden === true || old) canvas.change((v) => ({ ...v, x: v.x - arrow[0] * ARROW_STEP, y: v.y - arrow[1] * ARROW_STEP }));
      else {
        const by = e.shiftKey ? NUDGE.many : NUDGE.one;
        canvas.change((v) => v);
        void edits.edit([{ do: "screen", screen: taken.id, x: taken.x + arrow[0] * by, y: taken.y + arrow[1] * by }]);
      }
    } else {
      const action = designAction(e, onCanvas);
      if (action === null || !run(action)) return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  /** The same actions in the canvas's right-click menu and a layer's own. */
  const screenMenu = (s: GrantedScreen, M: (typeof MENUS)[keyof typeof MENUS]): ReactNode => (
    <>
      <M.Item disabled={s.rev === null || s.hidden === true} onSelect={() => play(s.id)}>
        Play from here
      </M.Item>
      <M.Separator />
      <M.Item onSelect={() => tools.setNaming(s.id)}>Rename</M.Item>
      <M.Item onSelect={() => void edits.edit([{ do: "duplicate", screen: s.id }])}>Duplicate</M.Item>
      {pages.length < 2 ? null : (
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
      <M.Item onSelect={() => hideScreen(s)}>{s.hidden === true ? "Show" : "Hide"}</M.Item>
      <M.Separator />
      <M.Item variant="destructive" onSelect={() => setRemoving({ screen: s })}>
        Remove
      </M.Item>
    </>
  );

  const pageMenu = (
    <div className="absolute top-3 left-3 flex max-w-9/10">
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
  const bar = (
    <div role="toolbar" aria-label="Canvas tools" className="absolute inset-x-0 bottom-3 mx-auto flex w-fit max-w-full items-center gap-0.5 rounded-xl border border-menu-border bg-menu-bg p-1 shadow-menu">
      {old ? null : (
        <>
          <span className="hidden @md/design:contents">
            <Tool action="move" label="Move" icon="cursor" on={tools.mode === "move"} testId="design-mode-move" onClick={() => tools.setMode("move")} />
          </span>
          <Tool action="select" label="Select" icon="select" on={tools.mode === "select"} testId="design-mode-select" onClick={() => mode("select")} />
          <Tool action="comment" label="Comment" icon="chatCircle" on={tools.mode === "comment"} testId="design-mode-comment" onClick={() => mode("comment")} />
          <Divider />
        </>
      )}
      <Tool action="layers" label="Layers" icon="layers" on={layers} testId="design-layers-toggle" onClick={() => run("layers")} />
      <Tool action="tweaks" label="Tweaks" icon="tweaks" on={tweaking} testId="design-tweaks-toggle" onClick={() => run("tweaks")} />
      <Divider />
      <span className="hidden @md/design:contents">
        <Tool action="zoom-out" label="Zoom out" icon="minus" testId="design-zoom-out" onClick={() => canvas.zoom(-1)} />
      </span>
      <button type="button" aria-label="Fit the page" title={`Fit the page (${keyOf("fit")})`} data-testid="design-zoom" onClick={canvas.fit} className="h-8 w-12 shrink-0 rounded-lg text-ui-sm text-text-muted tabular-nums outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
        {canvas.view === null ? "" : `${Math.round(canvas.view.scale * 100)}%`}
      </button>
      <span className="hidden @md/design:contents">
        <Tool action="zoom-in" label="Zoom in" icon="add" testId="design-zoom-in" onClick={() => canvas.zoom(1)} />
      </span>
      <Divider />
      <Button type="button" variant="ghost" size="sm" data-testid="design-play-open" disabled={flow.length === 0} title={`Play (${keyOf("play")})`} onClick={() => play()} className="h-8 gap-1.5 rounded-lg px-2.5">
        <Icon name="play" />
        Play
      </Button>
    </div>
  );

  return (
    <div ref={body} onKeyDown={onKeyDown} className="relative flex min-h-0 flex-1 flex-col @3xl/design:flex-row">
      {layers ? (
        <LayersPanel
          screens={there}
          screen={tools.spot?.screenId ?? tools.screen}
          selector={tools.spot?.picked?.target.selector ?? null}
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
            onTakeScreen: (id) => {
              tools.setSpot(null);
              tools.setScreen(id);
            },
            onTake: (s, l) => {
              if (old) return;
              tools.setMode("select");
              tools.setScreen(s.id);
              tools.setSpot({ screenId: s.id, point: { x: l.box.x + l.box.width / 2, y: l.box.y + l.box.height / 2 }, picked: l });
            },
            onPoint: setPointed,
            onHideScreen: hideScreen,
            onHide: (id, selector) => setHidden((all) => ({ ...all, [id]: all[id]?.includes(selector) === true ? all[id].filter((s) => s !== selector) : [...(all[id] ?? []), selector] })),
          }}
        />
      ) : null}
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={old}>
          <div className={cn("relative flex min-h-0 min-w-0 flex-1")}>
            <DesignCanvas artifact={artifact} newest={!old} screens={shown} tweaks={tweaks} canvas={canvas} tools={old ? null : tools} edits={edits} notes={notes} frames={frames} hidden={hidden} pointed={layers ? pointed : null}>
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
              {bar}
            </DesignCanvas>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
          {taken !== null ? (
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
      {tools.mode === "comment" && !old && notes !== null ? <CommentsPanel artifact={artifact} notes={notes} selected={tools.comment} onSelect={tools.openComment} onVersion={onVersion} /> : null}
      {playing === null ? null : (
        <DesignPlay
          title={artifact.title}
          screens={flow}
          start={playing}
          tweaks={tweaks}
          onClose={() => {
            setPlaying(null);
            window.setTimeout(focusCanvas, 0);
          }}
        />
      )}
      {removing === null ? null : <RemoveDialog removing={removing} page={page.name} screens={there.length} onClose={() => setRemoving(null)} onRemove={() => void edits.edit(["screen" in removing ? { do: "remove", screen: removing.screen.id } : { do: "remove-page", page: removing.page }])} />}
    </div>
  );
}

function RemoveDialog({ removing, page, screens, onRemove, onClose }: { removing: { readonly screen: GrantedScreen } | { readonly page: string }; page: string; screens: number; onRemove: () => void; onClose: () => void }) {
  const what = "screen" in removing ? removing.screen.name : page;
  return (
    <ConfirmDialog
      open
      danger
      title={`Remove ${what}?`}
      description={"screen" in removing || screens === 0 ? "The versions before this one keep it." : `Its ${screens === 1 ? "screen goes" : `${screens} screens go`} with it. The versions before this one keep them.`}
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
