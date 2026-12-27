import type { DesignEdit, GrantedScreen } from "@aftermath/contracts";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import type { DesignEdits } from "./design-edits";
import { inspect, type Inspected, previewStyle } from "./design-pick";
import { FIELD_GROUPS, INSPECTED, shared } from "./design-properties";
import { FieldBox, type NamedColor } from "./property-fields";

/*
 * Properties: the styles of the elements taken with Select, written on the elements themselves, or
 * the place and size of the screens taken with Move. A value shows at once and is stored once it
 * rests; no agent runs. What was set by hand can be taken off again.
 */

const REST_MS = 300;
type Set_ = Readonly<Record<string, string>>;

/** An element of a screen, by its path there. */
export interface ElementAt {
  readonly screen: GrantedScreen;
  readonly selector: string;
}
export interface ElementStyles {
  /** What the taken elements' own pages tell of them, in their order; null until they have. */
  readonly seen: readonly Inspected[] | null;
  /**
   * The same styles for each, or each its own. `done`: stored now; false: once they rest; `held`: only
   * shown, until the hand that carries them lets go.
   */
  readonly set: (styles: Set_ | readonly Set_[], done: boolean | "held") => void;
  /** What is shown and not stored, as edits to store with others: nothing is waiting then. */
  readonly take: () => { readonly edits: readonly DesignEdit[]; readonly back: readonly DesignEdit[] } | null;
  /** Stores what is waiting, now: a change of where elements stand comes after it. */
  readonly flush: () => void;
  /** Shows what is stored again. */
  readonly cancel: () => void;
}
interface Waiting {
  readonly elements: readonly ElementAt[];
  /** Of each element. */
  readonly sets: readonly Set_[];
  readonly old: readonly Set_[];
}
/** Its box with the size it is given, until its page tells it: the next key press counts from there. */
const grown = (full: Inspected["full"], set: Set_): Inspected["full"] => {
  const px = (name: string, was: number): number => (set["box-sizing"] === "border-box" && /^[\d.]+px$/.test(set[name] ?? "") ? Number.parseFloat(set[name]!) : was);
  return { ...full, width: px("width", full.width), height: px("height", full.height) };
};
/** One edit a screen where its elements get the same, else one an element. */
const styleEdits = (elements: readonly ElementAt[], sets: readonly Set_[]): DesignEdit[] => {
  const edits = new Map<string, { screen: string; selectors: string[]; set: Set_ }>();
  elements.forEach(({ screen, selector }, i) => {
    if (Object.keys(sets[i]!).length === 0) return;
    const key = `${screen.id} ${JSON.stringify(sets[i])}`;
    const one = edits.get(key);
    if (one === undefined) edits.set(key, { screen: screen.id, selectors: [selector], set: sets[i]! });
    else one.selectors.push(selector);
  });
  return [...edits.values()].map((e) => ({ do: "style", ...e }));
};

/** The taken elements' styles, read again each time a screen is drawn (`drawn`). */
export const useElementStyles = (frames: RefObject<Map<string, HTMLIFrameElement>>, elements: readonly ElementAt[], drawn: number, edits: DesignEdits): ElementStyles => {
  const key = elements.length === 0 ? "" : JSON.stringify(elements.map((e) => [e.screen.id, e.selector]));
  const sizes = elements.map((e) => `${e.screen.width}x${e.screen.height}`).join(" ");
  const [state, setState] = useState<{ readonly key: string; readonly seen: readonly Inspected[] } | null>(null);
  const [again, setAgain] = useState(0);
  const seen = state?.key === key && key !== "" ? state.seen : null;
  const waiting = useRef<Waiting | null>(null);
  const timer = useRef(0);
  const asking = useRef(false);
  const missed = useRef(false);
  const current = useRef({ key, elements });
  current.current = { key, elements };
  const { edit } = edits;
  /** Every element's, asked of each screen once. */
  const readAll = useCallback(async (of: readonly ElementAt[]): Promise<readonly Inspected[] | null> => {
    const screens = [...new Map(of.map((e) => [e.screen.id, e.screen])).values()];
    const found = new Map<string, readonly Inspected[]>();
    await Promise.all(
      screens.map(async (s) => {
        const all = await inspect(frames.current.get(s.id), s, of.filter((e) => e.screen.id === s.id).map((e) => e.selector), INSPECTED);
        if (all !== null) found.set(s.id, all);
      }),
    );
    if (found.size < screens.length) return null;
    const next = new Map<string, number>();
    return of.map(({ screen: { id } }) => {
      const i = next.get(id) ?? 0;
      next.set(id, i + 1);
      return found.get(id)![i]!;
    });
  }, [frames]);
  const show = useCallback((of: readonly ElementAt[], sets: readonly Set_[]): void => of.forEach((e, i) => previewStyle(frames.current.get(e.screen.id), [e.selector], sets[i]!)), [frames]);
  const taken = useCallback((): { readonly edits: readonly DesignEdit[]; readonly back: readonly DesignEdit[] } | null => {
    window.clearTimeout(timer.current);
    const w = waiting.current;
    waiting.current = null;
    return w === null || w.sets.every((s) => Object.keys(s).length === 0) ? null : { edits: styleEdits(w.elements, w.sets), back: styleEdits(w.elements, w.old) };
  }, []);
  const rest = useCallback((): void => {
    const w = waiting.current;
    const all = taken();
    if (w === null || all === null) return;
    void edit(all.edits, all.back).then((ok) => {
      // Refused: the screen goes back to what is stored.
      if (!ok) show(w.elements, w.old);
    });
  }, [edit, show, taken]);
  useEffect(() => {
    if (key === "") return;
    let stale = false;
    void readAll(current.current.elements).then((all) => {
      if (!stale && all !== null && waiting.current === null) setState({ key, seen: all });
    });
    return () => {
      stale = true;
    };
  }, [key, drawn, sizes, again, readAll]);
  // Another element, or the canvas closed: what was set last is stored first.
  useEffect(() => rest, [key, rest]);
  /** Where they are now: one question at a time, and once more for what was set meanwhile. */
  const follow = (): void => {
    if (asking.current) return void (missed.current = true);
    asking.current = true;
    missed.current = false;
    void readAll(elements).then((all) => {
      asking.current = false;
      if (current.current.key !== key) return;
      if (all !== null) setState((s) => (s?.key === key ? { key, seen: s.seen.map((one, i) => ({ ...one, box: all[i]!.box, full: all[i]!.full })) } : s));
      if (missed.current) follow();
    });
  };
  const set: ElementStyles["set"] = (styles, done) => {
    if (seen === null) return;
    const each = elements.map((_, i): Set_ => (Array.isArray(styles) ? (styles as readonly Set_[])[i]! : (styles as Set_)));
    const was = waiting.current;
    waiting.current = {
      elements,
      sets: each.map((one, i) => ({ ...was?.sets[i], ...one })),
      old: seen.map((s, i) => ({ ...Object.fromEntries(Object.keys(each[i]!).map((n) => [n, s.own[n] ?? ""])), ...was?.old[i] })),
    };
    show(elements, each);
    setState({ key, seen: seen.map((s, i) => ({ ...s, full: grown(s.full, each[i]!), own: { ...s.own, ...each[i] }, shown: { ...s.shown, ...Object.fromEntries(Object.entries(each[i]!).filter(([, v]) => v !== "")) } })) });
    follow();
    window.clearTimeout(timer.current);
    if (done === true) rest();
    else if (done === false) timer.current = window.setTimeout(rest, REST_MS);
  };
  const cancel = (): void => {
    const w = waiting.current;
    if (taken() === null || w === null) return;
    show(w.elements, w.old);
    setAgain((n) => n + 1);
  };
  return { seen, set, take: taken, flush: rest, cancel };
};

const START: Readonly<Record<string, string>> = { start: "left", end: "right" };
const PLACE = [
  { name: "x", label: "X", kind: "length" },
  { name: "y", label: "Y", kind: "length" },
  { name: "width", label: "Width", kind: "length", min: 100 },
  { name: "height", label: "Height", kind: "length", min: 100 },
] as const;

export function PropertiesPanel({
  within,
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
  /** The screens the elements are in. */
  within: readonly GrantedScreen[];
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
  const about = count > 0 ? within : screens;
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
  } else body = <p className="px-3 text-ui-sm text-text-muted">Take an element with Select, or a screen with Move. Shift, or a drag over them, takes several.</p>;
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
