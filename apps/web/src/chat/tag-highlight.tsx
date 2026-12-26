import { useEffect, useLayoutEffect, useRef, type CSSProperties, type JSX, type RefObject } from "react";
import { useUiFont } from "@/settings/fonts";
import { mirrorSegments, tagKindOf } from "./attachment-tags";

/*
 * Tints the attachment tags inside the composer input. A textarea cannot style a run of its own
 * text, so a mirror of the draft sits behind it: same box, same text metrics, same scroll, its text
 * transparent and only its tags painted. The textarea above it keeps a transparent background and
 * draws the real text, caret, selection, IME and spellcheck untouched; nothing here may move that
 * text, so the tag's visual padding is a box-shadow, never padding or margin.
 */

/** Every computed property that decides where a glyph of the textarea lands. */
export const TEXT_METRICS = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "fontFeatureSettings",
  "fontVariationSettings",
  "fontStretch",
  "textRendering",
  "textAlign",
  "fontKerning",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "tabSize",
  "whiteSpace",
  "overflowWrap",
  "wordBreak",
  "direction",
  "boxSizing",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "scrollbarGutter",
] as const;

const MIRROR_STYLE: CSSProperties = {
  position: "absolute",
  margin: 0,
  overflow: "hidden",
  color: "transparent",
  pointerEvents: "none",
  zIndex: 0,
  userSelect: "none",
  borderStyle: "solid",
  borderColor: "transparent",
};

const markStyle = (kind: "image" | "file"): CSSProperties => ({
  color: "inherit",
  background: `var(--tag-${kind}-bg)`,
  borderRadius: 3,
  padding: 0,
  margin: 0,
  border: 0,
  boxShadow: `0 0 0 2px var(--tag-${kind}-bg)`,
});

/** A mirror laid exactly over the input while `active`: its ref and style, for whoever paints text on it. */
export const useInputMirror = (
  getInput: () => HTMLTextAreaElement | null,
  active: boolean,
): { readonly ref: RefObject<HTMLDivElement | null>; readonly style: CSSProperties } => {
  const mirrorRef = useRef<HTMLDivElement>(null);
  // A font change (Settings → Appearance) re-renders, so the layout effect copies the new metrics.
  useUiFont();

  /** Lays the mirror exactly over the textarea, fractional pixels included (offset* round). */
  const syncGeometry = (mirror: HTMLDivElement, input: HTMLTextAreaElement): void => {
    const box = mirror.offsetParent;
    const at = input.getBoundingClientRect();
    const base = box instanceof HTMLElement ? box.getBoundingClientRect() : { top: 0, left: 0 };
    const clientTop = box instanceof HTMLElement ? box.clientTop : 0;
    const clientLeft = box instanceof HTMLElement ? box.clientLeft : 0;
    mirror.style.top = `${at.top - base.top - clientTop}px`;
    mirror.style.left = `${at.left - base.left - clientLeft}px`;
    mirror.style.width = `${at.width}px`;
    mirror.style.height = `${at.height}px`;
  };
  const syncScroll = (mirror: HTMLDivElement, input: HTMLTextAreaElement): void => {
    mirror.scrollTop = input.scrollTop;
  };
  const syncAll = (): void => {
    const mirror = mirrorRef.current;
    const input = getInput();
    if (mirror === null || input === null) return;
    const cs = getComputedStyle(input);
    for (const prop of TEXT_METRICS) mirror.style[prop] = cs[prop];
    syncGeometry(mirror, input);
    syncScroll(mirror, input);
  };

  // Every render: a keystroke's new text, height and scroll land in the same frame as the textarea's.
  useLayoutEffect(syncAll);

  useEffect(() => {
    if (!active) return;
    const input = getInput();
    if (input === null) return;
    // On mount the composer's ref may not have been set when the layout effect ran.
    syncAll();
    const onResize = (): void => {
      const mirror = mirrorRef.current;
      if (mirror === null) return;
      syncGeometry(mirror, input);
      // A scroll synced while the mirror was still its old size was clamped to its old max.
      syncScroll(mirror, input);
    };
    const onScroll = (): void => {
      const mirror = mirrorRef.current;
      if (mirror !== null) syncScroll(mirror, input);
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(input);
    input.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      input.removeEventListener("scroll", onScroll);
    };
    // Keyed on whether the layer exists; `getInput` reads a ref, so a fresh closure changes nothing.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  return { ref: mirrorRef, style: MIRROR_STYLE };
};

export function TagHighlight({
  text,
  tags,
  getInput,
}: {
  text: string;
  tags: ReadonlyArray<string>;
  getInput: () => HTMLTextAreaElement | null;
}): JSX.Element | null {
  const active = tags.length > 0;
  const mirror = useInputMirror(getInput, active);
  if (!active) return null;
  let offset = 0;
  return (
    <div ref={mirror.ref} aria-hidden="true" data-testid="composer-tag-highlight" style={mirror.style}>
      {mirrorSegments(text, tags).map((seg) => {
        const start = offset;
        offset += seg.text.length;
        if (!seg.tag) return seg.text;
        const kind = tagKindOf(seg.text);
        return (
          <mark
            key={start}
            data-testid="composer-tag-mark"
            data-tag-kind={kind}
            data-offset={start}
            style={markStyle(kind)}
          >
            {seg.text}
          </mark>
        );
      })}
    </div>
  );
}
