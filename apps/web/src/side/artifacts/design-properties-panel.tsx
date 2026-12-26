import type { DesignEdit, GrantedScreen } from "@aftermath/contracts";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import type { DesignEdits } from "./design-edits";
import { inspect, type Inspected, previewStyle } from "./design-pick";
import { ASKED, FIELD_GROUPS, shared } from "./design-properties";
import { FieldBox, type NamedColor } from "./property-fields";

/*
 * Properties: the styles of the elements taken with Select, written on the elements themselves, or
 * the place and size of the screens taken with Move. A value shows at once and is stored once it
 * rests; no agent runs. What was set by hand can be taken off again.
 */

const REST_MS = 300;
type Set_ = Readonly<Record<string, string>>;

export interface ElementStyles {
  /** What the taken elements' own page tells of them; null until it has. */
  readonly seen: readonly Inspected[] | null;
  readonly set: (styles: Set_, done: boolean) => void;
}

/** The taken elements of one screen: their styles, read again each time the screen is drawn (`drawn`). */
export const useElementStyles = (frames: RefObject<Map<string, HTMLIFrameElement>>, screen: GrantedScreen | null, selectors: readonly string[], drawn: number, edits: DesignEdits): ElementStyles => {
  const key = screen === null || selectors.length === 0 ? "" : JSON.stringify([screen.id, ...selectors]);
  const [state, setState] = useState<{ readonly key: string; readonly seen: readonly Inspected[] } | null>(null);
  const seen = state?.key === key && key !== "" ? state.seen : null;
  const waiting = useRef<{ readonly key: string; readonly screen: string; readonly selectors: readonly string[]; readonly set: Set_; readonly old: readonly Set_[] } | null>(null);
  const timer = useRef(0);
  const { edit } = edits;
  const rest = useCallback((): void => {
    window.clearTimeout(timer.current);
    const w = waiting.current;
    waiting.current = null;
    if (w === null) return;
    const frame = frames.current.get(w.screen);
    const back = w.selectors.map((selector, i): DesignEdit => ({ do: "style", screen: w.screen, selectors: [selector], set: w.old[i]! }));
    void edit([{ do: "style", screen: w.screen, selectors: [...w.selectors], set: w.set }], back).then((ok) => {
      // Refused: the screen goes back to what is stored.
      if (!ok) w.selectors.forEach((selector, i) => previewStyle(frame, [selector], w.old[i]!));
    });
  }, [edit, frames]);
  useEffect(() => {
    if (key === "" || screen === null) return;
    let stale = false;
    void inspect(frames.current.get(screen.id), screen, selectors, ASKED).then((all) => {
      if (!stale && all !== null && waiting.current === null) setState({ key, seen: all });
    });
    return () => {
      stale = true;
    };
  }, [key, drawn, screen?.width, screen?.height]);
  // Another element, or the canvas closed: what was set last is stored first.
  useEffect(() => rest, [key, rest]);
  const set = (styles: Set_, done: boolean): void => {
    if (seen === null || screen === null) return;
    const names = Object.keys(styles);
    const was = waiting.current;
    waiting.current = { key, screen: screen.id, selectors, set: { ...was?.set, ...styles }, old: seen.map((s, i) => ({ ...Object.fromEntries(names.map((n) => [n, s.own[n] ?? ""])), ...was?.old[i] })) };
    previewStyle(frames.current.get(screen.id), selectors, styles);
    setState({ key, seen: seen.map((s) => ({ ...s, own: { ...s.own, ...styles }, shown: { ...s.shown, ...Object.fromEntries(Object.entries(styles).filter(([, v]) => v !== "")) } })) });
    window.clearTimeout(timer.current);
    if (done) rest();
    else timer.current = window.setTimeout(rest, REST_MS);
  };
  return { seen, set };
};

const START: Readonly<Record<string, string>> = { start: "left", end: "right" };
const PLACE = [
  { name: "x", label: "X", kind: "length" },
  { name: "y", label: "Y", kind: "length" },
  { name: "width", label: "Width", kind: "length", min: 100 },
  { name: "height", label: "Height", kind: "length", min: 100 },
] as const;

export function PropertiesPanel({
  screen,
  screens,
  name,
  count,
  styles,
  colors,
  old,
  edits,
  menu,
  onUnlock,
  onClose,
}: {
  /** The screen the elements are in; null: none is taken. */
  screen: GrantedScreen | null;
  /** The screens taken. */
  screens: readonly GrantedScreen[];
  name: string;
  /** How many elements are taken. */
  count: number;
  styles: ElementStyles;
  colors: readonly NamedColor[];
  old: boolean;
  edits: DesignEdits;
  /** What else can be done with the elements. */
  menu: ReactNode;
  onUnlock: (screens: readonly GrantedScreen[]) => void;
  onClose: () => void;
}) {
  const about = count > 0 && screen !== null ? [screen] : screens;
  const locked = about.some((s) => s.locked === true);
  const disabled = old || locked;
  const title = count > 1 ? `${count} elements` : count === 1 ? name : screens.length > 1 ? `${screens.length} screens` : (screens[0]?.name ?? "Properties");
  let body: ReactNode;
  if (count > 0) {
    const { seen } = styles;
    body =
      seen === null ? (
        <p role="status" className="px-3 text-ui-sm text-text-muted">
          Reading
        </p>
      ) : (
        FIELD_GROUPS.filter((g) => g.when === undefined || seen.every((s) => g.when!(s.shown))).map((g) => (
          <fieldset key={g.title} className="border-t border-border px-3 py-2.5">
            <legend className="sr-only">{g.title}</legend>
            <h3 aria-hidden className="mb-1.5 text-ui-sm font-medium text-text">
              {g.title}
            </h3>
            <div className={g.title === "Padding" || g.title === "Margin" ? "grid grid-cols-4 gap-1.5" : "grid grid-cols-2 gap-2"}>
              {g.fields.map((f) => {
                const own = shared(seen.map((s) => s.own), f.name);
                // A named value reads as its name, not as what it comes to.
                const value = own !== null && own !== "" ? own : shared(seen.map((s) => s.shown), f.name);
                return <FieldBox key={f.name} field={f} value={value === null ? null : (START[value] ?? value)} own={own !== ""} disabled={disabled} colors={colors} onSet={(v, done) => styles.set({ [f.name]: v }, done)} />;
              })}
            </div>
          </fieldset>
        ))
      );
  } else if (screens.length > 0) {
    body = (
      <div className="grid grid-cols-2 gap-2 border-t border-border px-3 py-2.5">
        {PLACE.map((f) => {
          const values = screens.map((s) => ({ [f.name]: String(s[f.name]) }));
          return (
            <FieldBox
              key={f.name}
              field={f}
              value={shared(values, f.name)}
              disabled={disabled}
              onSet={(v) => {
                const n = Number.parseFloat(v);
                if (Number.isFinite(n)) void edits.edit(screens.map((s) => ({ do: "screen", screen: s.id, [f.name]: Math.round(n) })));
              }}
            />
          );
        })}
      </div>
    );
  } else body = <p className="px-3 text-ui-sm text-text-muted">Take an element with Select, or a screen with Move. Shift takes several.</p>;
  return (
    <aside data-testid="design-properties" aria-label="Properties" className="flex h-2/5 min-h-0 shrink-0 flex-col border-t border-border @3xl/design:h-auto @3xl/design:w-64 @3xl/design:border-t-0 @3xl/design:border-l">
      <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3">
        <h2 className="min-w-0 flex-1 truncate text-ui-base font-medium text-text">{title}</h2>
        {menu === null ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="icon-xs" aria-label="More" data-testid="design-properties-menu">
                <Icon name="more" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
              {menu}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close Properties" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      {locked && !old ? (
        <p className="flex items-center gap-2 px-3 pb-2 text-ui-sm text-text-muted">
          <Icon name="lock" size="sm" aria-hidden />
          <span className="flex-1">{about.length > 1 ? "Some are locked." : "This screen is locked."}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => onUnlock(about)}>
            Unlock
          </Button>
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto pb-3">{body}</div>
    </aside>
  );
}
