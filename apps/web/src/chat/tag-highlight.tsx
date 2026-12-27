import { type ComponentProps, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type MouseEvent, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";
import { useUiFont } from "@/settings/fonts";
import { mirrorSegments, splitTags, tagKindOf } from "./attachment-tags";
import { MentionHover, useMentionLook } from "./mention-chip";
import { type Mention, type MentionBook, tokenRanges } from "./mentions";
import type { TokenTone } from "./token";

/*
 * The chips inside the composer input: attachment tags, mentions, the command. A textarea cannot
 * style a run of its own text, so a mirror of the draft lies over it: same box, same text metrics,
 * same scroll, its text transparent and only its chips drawn, each covering its own characters. The
 * textarea under it draws the real text, caret, selection, IME and spellcheck untouched; nothing
 * here may move that text, so a chip's visual padding is a box-shadow, never padding or margin.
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

/** The chips the input's selection holds whole, by where they start. */
const useChosen = (getInput: () => HTMLTextAreaElement | null, text: string, active: boolean): string => {
  const [range, setRange] = useState("");
  useEffect(() => {
    if (!active) return;
    const read = (): void => {
      const input = getInput();
      const at = input === null || document.activeElement !== input || input.selectionStart === input.selectionEnd ? "" : `${input.selectionStart}:${input.selectionEnd}`;
      setRange(at);
    };
    read();
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
    // `getInput` reads a ref, so a fresh closure changes nothing.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [active, text]);
  return range;
};

type Piece = { readonly start: number; readonly text: string } & ({ readonly kind: "text" | "tag" | "command" } | { readonly kind: "mention"; readonly mention: Mention });

/** The input's text cut for the layer over it: attachment tags, mentions and the command it begins with. */
const piecesOf = (text: string, tags: ReadonlyArray<string>, book: MentionBook, command: string | null): Piece[] => {
  const out: Piece[] = [];
  let at = 0;
  const push = (piece: string, kind: "text" | "tag" | "command"): void => {
    if (piece === "") return;
    out.push({ start: at, text: piece, kind });
    at += piece.length;
  };
  const plain = (piece: string, last: boolean): void => {
    for (const seg of last ? mirrorSegments(piece, tags) : splitTags(piece, tags)) push(seg.text, seg.tag ? "tag" : "text");
  };
  const head = command !== null && text.startsWith(command) ? command : "";
  push(head, "command");
  let from = head.length;
  for (const r of tokenRanges(text)) {
    const mention = book.get(r.token);
    if (mention === undefined) continue;
    plain(text.slice(from, r.start), false);
    out.push({ start: at, text: r.token, kind: "mention", mention });
    at += r.token.length;
    from = r.end;
  }
  plain(text.slice(from), true);
  return out;
};

/** A chip over its own characters: it covers them, and draws them in its colour. */
function Chip({ tone, selected, icon, gone = false, className, children, ...rest }: ComponentProps<"mark"> & { tone: TokenTone; selected: boolean; icon?: ReactNode; gone?: boolean }) {
  return (
    <mark {...rest} data-tone={gone ? "plain" : tone} data-selected={selected ? "true" : undefined} data-gone={gone ? "true" : undefined} className={cn("am-chip", className)}>
      {icon === undefined ? null : <span className="am-chip-icon">{icon}</span>}
      {children}
    </mark>
  );
}

function MentionMark({ mention, text, ...rest }: { mention: Mention; text: string; selected: boolean } & Pick<ComponentProps<"mark">, "onMouseDown">) {
  const { tone, icon, gone } = useMentionLook(mention);
  return (
    <MentionHover mention={mention}>
      <Chip {...rest} data-testid="composer-mention" data-kind={mention.kind} tone={tone} gone={gone} icon={icon}>
        {text}
      </Chip>
    </MentionHover>
  );
}

export function TagHighlight({
  text,
  tags,
  book,
  command,
  commandTone,
  getInput,
}: {
  text: string;
  tags: ReadonlyArray<string>;
  book: MentionBook;
  /** The command the text begins with (`/review`), when it is one the agent has. */
  command: string | null;
  commandTone: TokenTone;
  getInput: () => HTMLTextAreaElement | null;
}): JSX.Element | null {
  const pieces = piecesOf(text, tags, book, command);
  const active = pieces.some((p) => p.kind !== "text");
  const mirror = useInputMirror(getInput, active);
  const chosen = useChosen(getInput, text, active);
  if (!active) return null;
  const [from, to] = chosen === "" ? [0, 0] : (chosen.split(":").map(Number) as [number, number]);
  return (
    <div ref={mirror.ref} aria-hidden="true" data-testid="composer-tag-highlight" style={{ ...mirror.style, zIndex: 2 }}>
      {pieces.map((p) => {
        if (p.kind === "text") return p.text;
        const end = p.start + p.text.length;
        const selected = from <= p.start && to >= end && to > from;
        // A press on a chip takes it whole: the next Delete removes it.
        const onMouseDown = (e: MouseEvent): void => {
          e.preventDefault();
          const input = getInput();
          input?.focus();
          input?.setSelectionRange(p.start, end);
        };
        if (p.kind === "mention") return <MentionMark key={p.start} mention={p.mention} text={p.text} selected={selected} onMouseDown={onMouseDown} />;
        if (p.kind === "command") {
          return (
            <Chip key={p.start} data-testid="composer-command-mark" tone={commandTone} selected={selected} onMouseDown={onMouseDown}>
              {p.text}
            </Chip>
          );
        }
        const kind = tagKindOf(p.text);
        return (
          <Chip key={p.start} data-testid="composer-tag-mark" data-tag-kind={kind} data-offset={p.start} tone={kind === "image" ? "pink" : "blue"} selected={selected} onMouseDown={onMouseDown}>
            {p.text}
          </Chip>
        );
      })}
    </div>
  );
}
