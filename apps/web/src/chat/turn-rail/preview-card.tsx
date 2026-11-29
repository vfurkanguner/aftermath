import { BookmarkIcon, GlobeIcon } from "lucide-react";
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { InlineCitationCard, InlineCitationSource } from "@/components/ai-elements/inline-citation";
import { HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { toggleBookmark, useThreadBookmarks } from "@/data/bookmarks";
import type { TurnView } from "@/data/thread-view";
import { TURN_RAIL_DASH_CENTER_PX, TURN_RAIL_HOVER_CLOSE_MS, TURN_RAIL_HOVER_OPEN_MS, TURN_RAIL_PREVIEW_LINES } from "./constants";
import { turnPreview } from "./preview-text";

/*
 * The turn rail's one preview card (phase 10, spec §11.7): AI Elements' InlineCitation hover card,
 * anchored to the hovered or focused tick through an invisible anchor the rail moves. It is the
 * only preview per rail, and its text is computed only for the tick it shows. The rail drives it
 * through `PreviewHandle`, so a hover never re-renders the rail or a tick. The body is the hover
 * card's content itself (what `InlineCitationCardBody` wraps): that wrapper's props are typed as a
 * plain div and drop `side`, `align` and `onEscapeKeyDown`, which the rail needs.
 */

/** Keys that scroll the focused conversation: pressed there, they close the card. */
const SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** A press inside the rail or its card is not "outside". */
const INSIDE_SELECTOR = '[data-testid="turn-rail"], [data-testid="turn-rail-preview"]';

export interface PreviewHandle {
  /** Opens (after `TURN_RAIL_HOVER_OPEN_MS`) on the tick at `index`, or moves an open card there. */
  show(index: number, tick: HTMLElement): void;
  /** Closes after `TURN_RAIL_HOVER_CLOSE_MS`, unless the pointer comes back first. */
  hide(): void;
  /** Closes now. */
  close(): void;
}

interface Shown {
  readonly index: number;
  readonly top: number;
  readonly turn: TurnView;
}

export function PreviewCard({
  ref,
  threadId,
  turnAt,
  scroller,
  onClosed,
}: {
  ref: Ref<PreviewHandle>;
  threadId: string;
  /** The card closed on its own (pointer out, Esc, outside press, a conversation scroll). */
  onClosed: () => void;
  /** The turn at an index, read at open time. */
  turnAt: (index: number) => TurnView | undefined;
  /** The conversation's scroll element: a scroll closes the card. */
  scroller: () => HTMLElement | null;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRef = useRef(false);
  openRef.current = open;
  const marks = useThreadBookmarks(threadId);

  const clearTimer = (): void => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
  };
  const place = (index: number, tick: HTMLElement): Shown | null => {
    const turn = turnAt(index);
    return turn === undefined ? null : { index, top: tick.offsetTop + TURN_RAIL_DASH_CENTER_PX, turn };
  };

  useImperativeHandle(
    ref,
    () => ({
      show: (index, tick) => {
        clearTimer();
        if (openRef.current) {
          setShown(place(index, tick));
          return;
        }
        timer.current = setTimeout(() => {
          timer.current = null;
          const next = place(index, tick);
          setShown(next);
          setOpen(next !== null);
        }, TURN_RAIL_HOVER_OPEN_MS);
      },
      hide: () => {
        clearTimer();
        if (!openRef.current) return;
        timer.current = setTimeout(() => {
          timer.current = null;
          setOpen(false);
        }, TURN_RAIL_HOVER_CLOSE_MS);
      },
      close: () => {
        clearTimer();
        setOpen(false);
      },
    }),
    // `turnAt` reads the rail's latest turns through a ref.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => clearTimer, []);

  // Every close, whatever caused it, re-arms the rail's hover.
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) onClosedRef.current();
    wasOpen.current = open;
  }, [open]);

  // While open, the card closes on: a press anywhere outside the rail and the card (this includes
  // the conversation's scrollbar), and any scroll the owner starts in the conversation (wheel, touch
  // or a scroll key). Not its `scroll` event: the bottom pin and the virtual list's measuring
  // scroll it on their own while a turn streams or a diagram renders, and the card would close the
  // moment it opened. Escape and pointer-out are Radix's, and the rail closes it on its own wheel.
  useEffect(() => {
    if (!open) return;
    const close = (): void => {
      clearTimer();
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (SCROLL_KEYS.has(event.key)) close();
    };
    const onPress = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest(INSIDE_SELECTOR) !== null) return;
      close();
    };
    const main = scroller();
    main?.addEventListener("wheel", close, { passive: true });
    main?.addEventListener("touchmove", close, { passive: true });
    main?.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      main?.removeEventListener("wheel", close);
      main?.removeEventListener("touchmove", close);
      main?.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, [open, scroller]);

  // Only the shown turn's preview is ever computed.
  const preview = useMemo(() => (shown === null ? null : turnPreview(shown.turn)), [shown]);
  const turnId = shown?.turn.turnId ?? null;
  const bookmarked = turnId !== null && marks.has(turnId);

  return (
    <InlineCitationCard
      open={open && shown !== null}
      onOpenChange={(next) => {
        // The rail opens the card; Radix only ever asks to close it (pointer out, Esc, outside press).
        if (next) return;
        clearTimer();
        timer.current = setTimeout(() => {
          timer.current = null;
          setOpen(false);
        }, TURN_RAIL_HOVER_CLOSE_MS);
      }}
    >
      <HoverCardTrigger asChild>
        <span aria-hidden="true" className="turn-rail-anchor" style={{ top: shown?.top ?? 0 }} />
      </HoverCardTrigger>
      {shown !== null && preview !== null ? (
        <HoverCardContent
          // A new tick remounts the card, so it is positioned at its new anchor.
          key={shown.index}
          data-testid="turn-rail-preview"
          // The card is portaled out of every landmark: it is its own (G16).
          role="region"
          aria-label="Turn preview"
          side="right"
          align="center"
          sideOffset={8}
          collisionPadding={8}
          onPointerEnter={clearTimer}
          onPointerLeave={() => {
            clearTimer();
            timer.current = setTimeout(() => {
              timer.current = null;
              setOpen(false);
            }, TURN_RAIL_HOVER_CLOSE_MS);
          }}
          onEscapeKeyDown={() => {
            clearTimer();
            setOpen(false);
          }}
          className="w-80 rounded-xl border border-border bg-surface-2 p-3 text-text shadow-lg"
        >
          <InlineCitationSource className="relative space-y-1.5 pr-7">
            {preview.url !== null ? (
              <div data-testid="turn-rail-preview-link" className="flex min-w-0 items-center gap-1.5 text-[13px] text-link">
                <GlobeIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">{preview.url}</span>
              </div>
            ) : null}
            {preview.title !== null ? (
              <p data-testid="turn-rail-preview-title" title={preview.title} className="truncate text-[13px] font-medium leading-snug text-text">
                {preview.title}
              </p>
            ) : null}
            {preview.text.length > 0 ? (
              <p
                data-testid="turn-rail-preview-text"
                className="turn-rail-preview-text text-[13px] leading-relaxed text-text-muted"
                style={{ WebkitLineClamp: TURN_RAIL_PREVIEW_LINES }}
              >
                {preview.text}
              </p>
            ) : null}
            <button
              type="button"
              data-testid="turn-rail-bookmark"
              aria-pressed={bookmarked}
              aria-label={bookmarked ? "Remove bookmark" : "Bookmark turn"}
              onClick={() => {
                if (turnId !== null) toggleBookmark(threadId, turnId);
              }}
              className="absolute top-0 right-0 flex size-6 items-center justify-center rounded text-text-muted hover:text-text focus-visible:outline-2 focus-visible:outline-text"
            >
              <BookmarkIcon className="size-4" fill={bookmarked ? "currentColor" : "none"} aria-hidden="true" />
            </button>
          </InlineCitationSource>
        </HoverCardContent>
      ) : null}
    </InlineCitationCard>
  );
}
