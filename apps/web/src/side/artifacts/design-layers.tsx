import { cn } from "@/lib/utils";
import { type GrantedScreen } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import type { Box } from "./canvas-view";
import { NameBox, type Taken } from "./design-canvas";
import { askLayers, type Layer } from "./design-pick";

/*
 * Layers: the open page's screens and what each is made of, as its own page tells. Closed until the
 * owner opens it. A row points at its place on the canvas; a click takes it; the eye hides it: a
 * screen for good (it stays in the design), an element only while looking.
 */

const KIND_ICONS: Readonly<Record<Layer["target"]["kind"], IconName>> = { button: "shapeBox", link: "link", field: "shapeText", heading: "shapeText", image: "image", text: "shapeText", area: "layers" };
/** A screen that is still loading does not answer: asked again this often. */
const AGAIN_MS = 500;
const TRIES = 8;

const useLayers = (frames: RefObject<Map<string, HTMLIFrameElement>>, screen: GrantedScreen, open: boolean): readonly Layer[] | null => {
  const [layers, setLayers] = useState<readonly Layer[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let over = false;
    let timer = 0;
    const read = async (left: number): Promise<void> => {
      const found = await askLayers(frames.current.get(screen.id), screen);
      if (over) return;
      if (found !== null || left === 0) setLayers(found ?? []);
      else timer = window.setTimeout(() => void read(left - 1), AGAIN_MS);
    };
    void read(TRIES);
    return () => {
      over = true;
      window.clearTimeout(timer);
    };
    // Read again when it is drawn again, not when it moves.
  }, [open, screen.id, screen.rev, screen.url]);
  return layers;
};

function Eye({ name, hidden, onToggle }: { name: string; hidden: boolean; onToggle: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={hidden ? `Show ${name}` : `Hide ${name}`}
      data-testid="design-layer-eye"
      onClick={onToggle}
      className={cn("shrink-0", !hidden && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100")}
    >
      <Icon name={hidden ? "hide" : "show"} />
    </Button>
  );
}

/** Alone; in or out of what is taken (Command); with everything up to it (Shift). */
export type TakeHow = "only" | "toggle" | "range";
const howOf = (e: { readonly shiftKey: boolean; readonly metaKey: boolean; readonly ctrlKey: boolean }): TakeHow => (e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "only");
/** Up and Down go from row to row, Right opens a screen, Left closes it. */
const onRowKeys = (e: KeyboardEvent<HTMLUListElement>): void => {
  const at = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>("[data-layer-row]") : null;
  if (at === null || e.metaKey || e.ctrlKey || e.altKey || !e.key.startsWith("Arrow")) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const opener = at.querySelector<HTMLElement>("[aria-expanded]");
    if (opener !== null && (opener.getAttribute("aria-expanded") === "true") === (e.key === "ArrowLeft")) opener.click();
    return;
  }
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-layer-row]")];
  rows[rows.indexOf(at) + (e.key === "ArrowDown" ? 1 : -1)]?.querySelector<HTMLElement>("[data-layer-take]")?.focus();
};

interface LayerActions {
  readonly frames: RefObject<Map<string, HTMLIFrameElement>>;
  /** Null on an earlier version: it is only looked at. */
  readonly menu: ((screen: GrantedScreen) => ReactNode) | null;
  readonly onTakeScreen: (id: string, how: TakeHow) => void;
  /** `layers`: its screen's, in the order they are listed. */
  readonly onTake: (screen: GrantedScreen, layer: Layer, how: TakeHow, layers: readonly Layer[]) => void;
  readonly onPoint: (at: { readonly screenId: string; readonly box: Box } | null) => void;
  readonly onHideScreen: (screen: GrantedScreen) => void;
  readonly onLockScreen: (screen: GrantedScreen) => void;
  readonly onHide: (screenId: string, selector: string) => void;
}

const ROW = "group flex h-7 items-center gap-1 rounded-md pr-1 text-ui-base hover:bg-surface-2";

function ScreenLayers({ screen, taken, takenSelectors, naming, onName, hidden, actions }: { screen: GrantedScreen; taken: boolean; takenSelectors: readonly string[]; naming: boolean; onName: (name: string | null) => void; hidden: readonly string[]; actions: LayerActions }) {
  const [open, setOpen] = useState(false);
  const drawn = screen.rev !== null && screen.hidden !== true;
  const layers = useLayers(actions.frames, screen, open && drawn);
  return (
    <li>
      <div data-testid="design-layer-screen" data-layer-row="" data-screen={screen.id} className={cn(ROW, taken && "bg-surface-2", screen.hidden === true && "text-text-muted")} onPointerEnter={() => actions.onPoint(screen.hidden === true ? null : { screenId: screen.id, box: { x: 0, y: 0, width: screen.width, height: screen.height } })}>
        <button type="button" aria-label={open ? `Close ${screen.name}` : `Open ${screen.name}`} aria-expanded={open && drawn} disabled={!drawn} onClick={() => setOpen((o) => !o)} className="flex size-6 shrink-0 items-center justify-center rounded-sm text-text-muted outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:invisible">
          <Icon name={open && drawn ? "chevronDown" : "chevronRight"} size="sm" />
        </button>
        {naming ? (
          <NameBox name={screen.name} label="Screen name" className="h-6 flex-1" onDone={onName} />
        ) : (
          <button type="button" data-layer-take="" aria-current={taken} onClick={(e) => actions.onTakeScreen(screen.id, howOf(e))} className="min-w-0 flex-1 truncate rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {screen.name}
            {screen.group ? <span className="pl-1.5 text-ui-sm text-text-muted">{screen.group}</span> : null}
          </button>
        )}
        {actions.menu === null || naming ? null : (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Actions for ${screen.name}`} data-testid="design-layer-menu" className="shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100">
                  <Icon name="more" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
                {actions.menu(screen)}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={screen.locked === true ? `Unlock ${screen.name}` : `Lock ${screen.name}`}
              data-testid="design-layer-lock"
              onClick={() => actions.onLockScreen(screen)}
              className={cn("shrink-0", screen.locked !== true && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100")}
            >
              <Icon name={screen.locked === true ? "lock" : "unlock"} />
            </Button>
            <Eye name={screen.name} hidden={screen.hidden === true} onToggle={() => actions.onHideScreen(screen)} />
          </>
        )}
      </div>
      {open && drawn ? (
        layers === null ? (
          <p role="status" className="py-1 pl-7 text-ui-sm text-text-muted">
            Reading
          </p>
        ) : (
          <ul aria-label={`Layers of ${screen.name}`}>
            {layers.map((l, i) => {
              const { selector } = l.target;
              const gone = hidden.includes(selector);
              return (
                <li key={`${selector} ${i}`} data-testid="design-layer" data-layer-row="" className={cn(ROW, selector !== "" && takenSelectors.includes(selector) && "bg-surface-2", gone && "text-text-muted")} style={{ paddingLeft: 24 + Math.min(l.depth, 8) * 12 }} onPointerEnter={() => actions.onPoint({ screenId: screen.id, box: l.box })}>
                  <Icon name={KIND_ICONS[l.target.kind]} size="sm" className="shrink-0 text-text-muted" aria-hidden />
                  <button type="button" data-layer-take="" onClick={(e) => actions.onTake(screen, l, howOf(e), layers)} className="min-w-0 flex-1 truncate rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {l.name}
                  </button>
                  {selector === "" ? null : <Eye name={l.name} hidden={gone} onToggle={() => actions.onHide(screen.id, selector)} />}
                </li>
              );
            })}
            {layers.length === 0 ? <li className="py-1 pl-7 text-ui-sm text-text-muted">Nothing to show</li> : null}
          </ul>
        )
      ) : null}
    </li>
  );
}

export function LayersPanel({ screens, taken, elements, naming, onName, hidden, actions, onClose }: { screens: readonly GrantedScreen[]; taken: readonly string[]; elements: readonly Taken[]; naming: string | null; onName: (id: string, name: string | null) => void; hidden: Readonly<Record<string, readonly string[]>>; actions: LayerActions; onClose: () => void }) {
  return (
    <aside
      data-testid="design-layers"
      aria-label="Layers"
      onPointerLeave={() => actions.onPoint(null)}
      className="flex h-2/5 min-h-0 shrink-0 flex-col border-b border-border @3xl/design:h-auto @3xl/design:w-60 @3xl/design:border-r @3xl/design:border-b-0"
    >
      <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3">
        <h2 className="flex-1 text-ui-base font-medium text-text">Layers</h2>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close Layers" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <ul onKeyDown={onRowKeys} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3 text-text">
        {screens.map((s) => (
          <ScreenLayers key={s.id} screen={s} taken={taken.includes(s.id)} takenSelectors={elements.filter((t) => t.screenId === s.id).map((t) => t.target.selector)} naming={naming === s.id} onName={(name) => onName(s.id, name)} hidden={hidden[s.id] ?? []} actions={actions} />
        ))}
        {screens.length === 0 ? <li className="px-2 text-ui-sm text-text-muted">No screens on this page</li> : null}
      </ul>
    </aside>
  );
}
