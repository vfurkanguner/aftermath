/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/*
 * The part of the picker that runs in a page, in a world of its own: the page shares its elements
 * with it, never its variables. `pagePicker` is sent as text (`toString`), so it may use nothing
 * from outside its own body. What it draws sits in a closed shadow root over the page, hidden from
 * its accessibility tree, and is taken away for every picture.
 */

export type PickKind = "button" | "link" | "field" | "heading" | "image" | "text" | "area";

/** An element or an area as the page's side tells it. All words are the page's own. */
export interface PageElement {
  readonly id: string;
  readonly kind: PickKind;
  readonly label: string;
  readonly selector: string;
  readonly html: string;
  /** Its place on the screen now, and in the whole page. */
  readonly rect: PageRect;
  readonly place: PageRect;
}
export interface PageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
/** What is found again after the page loads anew. */
export type PageKept = Pick<PageElement, "id" | "kind" | "label" | "selector" | "place">;

export type PickerPageEvent =
  | { readonly type: "picked"; readonly pick: PageElement }
  | { readonly type: "gone"; readonly id: string; readonly gone: boolean }
  | { readonly type: "stopped" };

export interface PickerPage {
  /** The next thing that happens; one waiter at a time. */
  next(): Promise<PickerPageEvent>;
  /** `says`: the line at the bottom, on a page where only a picture can be taken. */
  select(on: boolean, says: string | null): void;
  keep(kept: ReadonlyArray<PageKept>, mark: string | null): void;
  /** Takes the drawing away for a picture of `place`; where it is on the screen, null when it is not. */
  hide(place: PageRect | null): Promise<PageRect | null>;
  show(): void;
}

export const pagePicker = (): PickerPage => {
  const BLUE = "#5b9dff";
  const INK = "#0d0d0e";
  const FONT = "500 12px/16px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  const DRAG = 6;
  /** A page that draws itself gets this long before what was selected counts as gone. */
  const FIND_MS = 2500;
  const HTML_MAX = 600;
  const LABEL = 80;

  interface Kept extends PageKept {
    el: Element | null;
    since: number;
    gone: boolean;
    box: HTMLElement;
    tag: HTMLElement;
  }
  const queue: PickerPageEvent[] = [];
  let waiter: ((e: PickerPageEvent) => void) | null = null;
  const tell = (e: PickerPageEvent): void => {
    if (waiter === null) queue.push(e);
    else {
      const w = waiter;
      waiter = null;
      w(e);
    }
  };

  const make = (style: Partial<CSSStyleDeclaration>, text = ""): HTMLElement => {
    const el = document.createElement("div");
    Object.assign(el.style, { position: "fixed", boxSizing: "border-box", pointerEvents: "none", font: FONT, ...style });
    el.textContent = text;
    return el;
  };
  const host = make({ inset: "0", zIndex: "2147483647", border: "0", margin: "0", padding: "0", background: "none" });
  host.setAttribute("aria-hidden", "true");
  const root = host.attachShadow({ mode: "closed" });
  const glass = make({ inset: "0", pointerEvents: "auto", cursor: "default", display: "none" });
  const hover = make({ border: `2px solid ${BLUE}`, borderRadius: "8px", display: "none" });
  const tagStyle: Partial<CSSStyleDeclaration> = { background: BLUE, color: INK, padding: "2px 7px", borderRadius: "5px", whiteSpace: "nowrap", fontWeight: "600" };
  const hoverTag = make({ ...tagStyle, display: "none" });
  const drag = make({ border: `2px dashed ${BLUE}`, borderRadius: "8px", background: "rgba(91,157,255,.12)", display: "none" });
  const hint = make({
    left: "50%", bottom: "20px", transform: "translateX(-50%)", display: "none", alignItems: "center", gap: "8px", padding: "8px 10px 8px 12px",
    borderRadius: "9px", background: INK, color: "#ececee", border: "1px solid #2c2c2f", whiteSpace: "nowrap", boxShadow: "0 6px 24px rgba(0,0,0,.35)", fontSize: "13px",
  });
  const hintText = make({ position: "static" });
  const esc = make({ position: "static", color: "#9a9aa0", border: "1px solid #2c2c2f", borderRadius: "5px", padding: "0 5px", fontSize: "11px" }, "Esc");
  hint.append(hintText, esc);
  const boxes = make({ inset: "0" });
  root.append(glass, boxes, hover, hoverTag, drag, hint);

  let on = false;
  let says: string | null = null;
  let mark: string | null = null;
  let kept: Kept[] = [];
  let from: { x: number; y: number } | null = null;
  let dragging = false;
  let count = 0;

  const words = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL);
  const FIELD = "input:not([type=button]):not([type=submit]):not([type=reset]):not([type=hidden]),select,textarea,[contenteditable=''],[contenteditable=true],[role=textbox],[role=combobox]";
  const BUTTON = "button,input[type=button],input[type=submit],input[type=reset],[role=button],[role=tab],[role=switch],[role=menuitem],summary";
  const LINK = "a[href],[role=link]";
  const HEADING = "h1,h2,h3,h4,h5,h6,[role=heading]";
  const IMAGE = "img,svg,picture,video,canvas,[role=img]";
  const labelOfField = (el: Element): HTMLElement | null =>
    el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? (el.labels?.[0] ?? null) : null;
  const ariaLabel = (el: Element): string => {
    const by = el.getAttribute("aria-labelledby");
    const named = by === null ? null : document.getElementById(by.split(/\s+/)[0] ?? "");
    return words(el.getAttribute("aria-label")) || words(named?.textContent);
  };
  const kindOf = (el: Element): PickKind => {
    if (el.matches(BUTTON)) return "button";
    if (el.matches(LINK)) return "link";
    if (el.matches(FIELD) || fieldIn(el) !== null) return "field";
    if (el.matches(HEADING)) return "heading";
    if (el.matches(IMAGE)) return "image";
    return el.querySelector("div,section,ul,ol,table,form,p,button,input,h1,h2,h3,h4,h5,h6,img") === null ? "text" : "area";
  };
  /** The one field an element wraps with its label. */
  function fieldIn(el: Element): Element | null {
    const fields = el.querySelectorAll(FIELD);
    return fields.length === 1 && el.querySelectorAll(`label,legend`).length === 1 && el.querySelector(`${BUTTON},${LINK}`) === null ? fields[0]! : null;
  }
  const labelOf = (el: Element, kind: PickKind): string => {
    const aria = ariaLabel(el);
    if (aria !== "") return aria;
    if (kind === "field") {
      const field = el.matches(FIELD) ? el : (fieldIn(el) ?? el);
      return ariaLabel(field) || words(labelOfField(field)?.textContent) || words(field.getAttribute("placeholder")) || words(field.getAttribute("name"));
    }
    if (kind === "image") return words(el.getAttribute("alt")) || words(el.querySelector("title")?.textContent);
    if (el instanceof HTMLInputElement) return words(el.value);
    if (kind === "area") return words(el.querySelector(HEADING)?.textContent);
    return words(el instanceof HTMLElement ? el.innerText : el.textContent) || words(el.getAttribute("title"));
  };
  const pathOf = (el: Element): string => {
    const parts: string[] = [];
    for (let at: Element | null = el; at !== null && at !== document.documentElement && parts.length < 12; at = at.parentElement) {
      if (/^[A-Za-z][\w-]{0,60}$/.test(at.id) && document.querySelectorAll(`#${at.id}`).length === 1) {
        parts.unshift(`#${at.id}`);
        break;
      }
      const name = at.localName;
      if (!/^[a-z][a-z0-9-]*$/.test(name)) return "";
      const same = at.parentElement === null ? [] : [...at.parentElement.children].filter((c) => c.localName === name);
      parts.unshift(same.length > 1 ? `${name}:nth-of-type(${same.indexOf(at) + 1})` : name);
    }
    const path = parts.join(" > ");
    return path.length > 400 ? "" : path;
  };
  const htmlOf = (el: Element): string => {
    const copy = el.cloneNode(true) as Element;
    for (const at of [copy, ...copy.querySelectorAll("*")]) {
      if (at.matches("script,style")) at.textContent = "";
      if (at.matches("input[type=password],input[type=hidden]")) at.removeAttribute("value");
      for (const a of [...at.attributes]) if (a.name === "nonce" || /^data:/.test(a.value) || a.value.length > 300) at.removeAttribute(a.name);
    }
    return copy.outerHTML.replace(/\s+/g, " ").slice(0, HTML_MAX);
  };
  const plain = (r: DOMRect | PageRect): PageRect => ({ x: r.x, y: r.y, width: r.width, height: r.height });
  const inPage = (r: PageRect): PageRect => ({ x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height });

  /** What the owner means by what is under the pointer: the whole button, a field with its label. */
  const meant = (x: number, y: number): Element | null => {
    const under = document.elementsFromPoint(x, y).find((e) => e !== host);
    if (under === undefined || under === document.documentElement || under === document.body) return null;
    const act = under.closest(`${BUTTON},${LINK}`);
    if (act !== null) return act;
    const label = under.closest("label");
    const field = under.closest(FIELD) ?? (label instanceof HTMLLabelElement ? label.control : null);
    if (field !== null) {
      const parent = field.parentElement;
      return parent !== null && fieldIn(parent) === field ? parent : field;
    }
    return under.closest(HEADING) ?? under.closest("svg") ?? under;
  };
  const element = (el: Element): PageElement => {
    const kind = kindOf(el);
    const rect = plain(el.getBoundingClientRect());
    return { id: "", kind, label: labelOf(el, kind), selector: pathOf(el), html: htmlOf(el), rect, place: inPage(rect) };
  };
  const area = (r: PageRect): PageElement => {
    const inside = [...document.body.querySelectorAll("*")].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && b.left >= r.x && b.top >= r.y && b.right <= r.x + r.width && b.bottom <= r.y + r.height;
    });
    const names: string[] = [];
    for (const e of inside) {
      if (!e.matches(`${FIELD},${BUTTON},${LINK},${HEADING},${IMAGE}`) || e.closest(`${BUTTON},${LINK}`) !== (e.matches(`${BUTTON},${LINK}`) ? e : null)) continue;
      const name = labelOf(e, kindOf(e));
      if (name !== "" && !names.includes(name)) names.push(name);
      if (names.length === 3) break;
    }
    let around: Element | null = inside[0] ?? null;
    while (around !== null && !inside.every((e) => around!.contains(e))) around = around.parentElement;
    return {
      id: "", kind: "area", label: names.join(", ").slice(0, LABEL),
      selector: around === null || around === document.body ? "" : pathOf(around),
      html: around === null || around === document.body ? "" : htmlOf(around),
      rect: r, place: inPage(r),
    };
  };

  const place = (el: HTMLElement, r: PageRect, out: number): void => {
    Object.assign(el.style, { left: `${r.x - out}px`, top: `${r.y - out}px`, width: `${r.width + 2 * out}px`, height: `${r.height + 2 * out}px`, display: "block" });
  };
  const tagAt = (el: HTMLElement, r: PageRect, out: number): void => {
    const below = r.y + r.height + out + 6;
    Object.assign(el.style, { left: `${Math.max(4, r.x - out)}px`, top: `${below + 22 > innerHeight ? Math.max(4, r.y - out - 26) : below}px`, display: "block" });
  };
  const KIND: Record<PickKind, string> = { button: "Button", link: "Link", field: "Field", heading: "Heading", image: "Image", text: "Text", area: "Area" };
  const noHover = (): void => {
    for (const el of [hover, hoverTag, drag]) el.style.display = "none";
  };
  const saysNow = (): void => {
    hint.style.display = on ? "flex" : "none";
    hintText.textContent = says !== null ? says : dragging ? "Drag around what you mean" : kept.length === 0 ? "Click what you want to change" : "Click more, or type what to change";
  };

  const again = (k: Kept): Element | null => {
    if (k.kind === "area") return document.body;
    let found: Element | null = null;
    try {
      found = k.selector === "" ? null : document.querySelector(k.selector);
    } catch {
      return null;
    }
    if (found === null) return null;
    // While the agent changes it, its words may change too.
    return mark !== null || labelOf(found, k.kind) === k.label ? found : null;
  };
  const still = (k: Kept): boolean => {
    if (k.kind === "area") return true;
    if (k.el === null || !k.el.isConnected) k.el = again(k);
    else if (mark === null && (k.kind === "button" || k.kind === "link" || k.kind === "heading") && labelOf(k.el, k.kind) !== k.label) return false;
    return k.el !== null && k.el.getClientRects().length > 0;
  };
  const draw = (): void => {
    for (const [i, k] of kept.entries()) {
      const here = still(k);
      if (here) k.since = 0;
      else if (k.since === 0) k.since = performance.now();
      const gone = !here && performance.now() - k.since > FIND_MS;
      if (gone !== k.gone) {
        k.gone = gone;
        tell({ type: "gone", id: k.id, gone });
      }
      if (!here) {
        k.box.style.display = "none";
        k.tag.style.display = "none";
        continue;
      }
      const r = k.kind === "area" ? { ...k.place, x: k.place.x - scrollX, y: k.place.y - scrollY } : plain(k.el!.getBoundingClientRect());
      const out = k.kind === "area" ? 0 : 5;
      place(k.box, r, out);
      if (mark === null && kept.length > 1) {
        k.tag.textContent = String(i + 1);
        Object.assign(k.tag.style, { padding: "0", width: "18px", textAlign: "center", lineHeight: "18px", borderRadius: "9px", left: `${r.x + r.width + out - 10}px`, top: `${r.y - out - 8}px`, display: "block" });
      } else if (mark !== null || !on) {
        k.tag.textContent = mark ?? "Selected";
        Object.assign(k.tag.style, { padding: tagStyle.padding, width: "auto", lineHeight: "16px", borderRadius: "5px" });
        if (mark === null || i === 0) tagAt(k.tag, r, out);
      } else k.tag.style.display = "none";
    }
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  const follow = (): void => {
    const needed = on || kept.length > 0;
    if (needed && !host.isConnected) document.documentElement.append(host);
    if (!needed) host.remove();
    if (needed && timer === null) {
      timer = setInterval(draw, 150);
      addEventListener("scroll", draw, true);
      addEventListener("resize", draw);
    } else if (!needed && timer !== null) {
      clearInterval(timer);
      timer = null;
      removeEventListener("scroll", draw, true);
      removeEventListener("resize", draw);
    }
    draw();
    saysNow();
  };
  const keepOne = (p: PageKept, el: Element | null): Kept => {
    const box = make({ border: `2px ${p.kind === "area" ? "dashed" : "solid"} ${BLUE}`, borderRadius: "8px", display: "none", ...(p.kind === "area" ? { background: "rgba(91,157,255,.08)" } : {}) });
    const tag = make({ ...tagStyle, display: "none" });
    boxes.append(box, tag);
    return { ...p, el, since: 0, gone: false, box, tag };
  };

  const boxOfDrag = (e: MouseEvent): PageRect => ({ x: Math.min(from!.x, e.clientX), y: Math.min(from!.y, e.clientY), width: Math.abs(e.clientX - from!.x), height: Math.abs(e.clientY - from!.y) });
  glass.addEventListener("mousedown", (e) => {
    e.preventDefault();
    if (e.button === 0 && e.isTrusted) from = { x: e.clientX, y: e.clientY };
  });
  glass.addEventListener("mousemove", (e) => {
    if (from !== null && (dragging || Math.hypot(e.clientX - from.x, e.clientY - from.y) > DRAG)) {
      if (!dragging) {
        dragging = true;
        noHover();
        saysNow();
      }
      place(drag, boxOfDrag(e), 0);
      return;
    }
    const el = meant(e.clientX, e.clientY);
    if (el === null) return noHover();
    const r = plain(el.getBoundingClientRect());
    place(hover, r, 5);
    hover.style.boxShadow = kept.length === 0 ? "0 0 0 9999px rgba(13,13,14,.5)" : "none";
    hoverTag.textContent = KIND[kindOf(el)];
    tagAt(hoverTag, r, 5);
  });
  glass.addEventListener("mouseleave", () => {
    if (!dragging) noHover();
  });
  glass.addEventListener("mouseup", (e) => {
    if (from === null || e.button !== 0) return;
    const r = boxOfDrag(e);
    const wasArea = dragging;
    from = null;
    dragging = false;
    noHover();
    const el = wasArea ? null : meant(e.clientX, e.clientY);
    // The same element again: it is let go.
    const picked = wasArea ? area(r) : el === null || kept.some((k) => k.el === el) ? null : element(el);
    if (picked !== null) {
      const pick = { ...picked, id: `p${Date.now().toString(36)}${(count += 1)}` };
      kept = [...kept, keepOne(pick, el)];
      tell({ type: "picked", pick });
    }
    follow();
  });
  glass.addEventListener(
    "wheel",
    (e) => {
      // The glass lies over what would scroll.
      for (let at = document.elementsFromPoint(e.clientX, e.clientY).find((x) => x !== host) ?? null; at !== null; at = at.parentElement) {
        const before = at.scrollTop + at.scrollLeft;
        if (at.scrollHeight > at.clientHeight || at.scrollWidth > at.clientWidth) at.scrollBy(e.deltaX, e.deltaY);
        if (at.scrollTop + at.scrollLeft !== before) {
          e.preventDefault();
          noHover();
          return;
        }
      }
    },
    { passive: false },
  );
  const frames = (): Promise<void> =>
    new Promise((done) => {
      const end = setTimeout(done, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(end); done(); }));
    });

  return {
    next: () => new Promise((resolve) => {
      const first = queue.shift();
      if (first === undefined) waiter = resolve;
      else resolve(first);
    }),
    select: (now, line) => {
      on = now;
      says = line;
      from = null;
      dragging = false;
      glass.style.display = on ? "block" : "none";
      noHover();
      follow();
    },
    keep: (list, as) => {
      mark = as;
      const next = list.map((p) => kept.find((k) => k.id === p.id) ?? keepOne(p, null));
      for (const k of kept) {
        if (next.includes(k)) continue;
        k.box.remove();
        k.tag.remove();
      }
      kept = next;
      follow();
    },
    hide: async (wanted) => {
      host.style.visibility = "hidden";
      await frames();
      if (wanted === null) return null;
      const x = Math.max(0, wanted.x - scrollX);
      const y = Math.max(0, wanted.y - scrollY);
      const right = Math.min(innerWidth, wanted.x - scrollX + wanted.width);
      const bottom = Math.min(innerHeight, wanted.y - scrollY + wanted.height);
      return right - x < 2 || bottom - y < 2 ? null : { x, y, width: right - x, height: bottom - y };
    },
    show: () => {
      host.style.visibility = "visible";
    },
  };
};
