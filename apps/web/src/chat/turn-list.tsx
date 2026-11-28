import type { TurnView } from "@/data/thread-view";
import { useThread } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { Turn } from "./turn";

/**
 * Marks `StickToBottom.Content`'s scroll element (its `scrollClassName`, set by `ChatArea`), so
 * the list finds its scroll element by name, never by DOM depth.
 */
export const TURN_SCROLL_CLASS = "turn-scroll";
/** A virtualizer that never shifts the view for a measured height. */
const NEVER_ADJUST = (): boolean => false;
/** A thread with at least this many turns renders only the turns near the viewport. */
export const VIRTUALIZE_MIN_TURNS = 40;
/** A turn's height before it has been measured. */
export const ESTIMATED_TURN_PX = 480;
/** Turns kept mounted beyond each edge of the viewport. */
export const TURN_OVERSCAN = 4;
/**
 * The scroll position is read this long after a scroll event: `use-stick-to-bottom` decides
 * whether the scroll escaped its lock in a 1 ms timer, and its verdict is what gets kept.
 */
const ESCAPE_VERDICT_DELAY_MS = 2;
/**
 * After a mount or a re-show the virtualizer measures the turns it estimated in bulk, and each
 * measurement moves the bottom. For at most this long (or until the list stops changing size)
 * a reader following the bottom is pinned there at once, on every commit and every frame: the
 * bottom is never handed to `use-stick-to-bottom`'s smooth spring, whose fixed frame count
 * turns into seconds when frames are slow (Phase 4b final review, I1).
 */
const SETTLE_MAX_MS = 1_000;
/** The list has settled once this many frames in a row saw no change of its height. */
const SETTLE_QUIET_FRAMES = 2;

type StickContext = ReturnType<typeof useStickToBottomContext>;

/** Where the reader was when the panel was last shown: escaped up to `top`, or following the bottom. */
type KeptScroll = { top: number; escaped: boolean };

const toBottom = (el: HTMLElement | null): void => {
  if (el !== null) el.scrollTop = el.scrollHeight;
};

/**
 * A hidden dock panel is detached from the document (`onlyWhenVisible`), which resets its
 * scroll position and makes `use-stick-to-bottom` believe it is at the bottom again. While the
 * panel is shown, this keeps where the reader was, so the re-show can put them back.
 */
function useKeptScroll(ctx: StickContext, visible: boolean): RefObject<KeptScroll | null> {
  const kept = useRef<KeptScroll | null>(null);
  const shown = useRef(visible);
  useLayoutEffect(() => {
    shown.current = visible;
  }, [visible]);
  useEffect(() => {
    const el = ctx.scrollRef.current;
    if (el === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // A detached (hidden) panel reads as scrolled to 0: never keep that.
        if (!shown.current || !el.isConnected || el.clientHeight === 0) return;
        kept.current = { top: el.scrollTop, escaped: !ctx.state.isAtBottom };
      }, ESCAPE_VERDICT_DELAY_MS);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      clearTimeout(timer);
    };
  }, [ctx.scrollRef, ctx.state]);
  return kept;
}

/**
 * Runs `onShow` when a hidden panel is shown again (not on mount), before paint. A reader who
 * had scrolled up is put back where they were and stays escaped from the bottom lock; the
 * return value says whether that happened.
 */
function useReshow(
  ctx: StickContext,
  visible: boolean,
  kept: RefObject<KeptScroll | null>,
  onShow: (restored: boolean) => void,
) {
  const wasVisible = useRef(visible);
  const latest = useRef(onShow);
  latest.current = onShow;
  useLayoutEffect(() => {
    const reshown = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!reshown) return;
    const saved = kept.current;
    let restored = false;
    if (saved !== null && saved.escaped && ctx.scrollRef.current !== null) {
      // Through the library's setter, so its scroll handler does not read this as the reader's own scroll.
      ctx.state.scrollTop = saved.top;
      ctx.stopScroll();
      restored = true;
    }
    latest.current(restored);
  }, [visible, ctx, kept]);
}

type ListProps = {
  threadId: string;
  agentLabel: string;
  turns: TurnView[];
  /** Virtual mode: only the turns near the viewport are mounted, each absolutely placed. */
  virtual: boolean;
  visible: boolean;
  ctx: StickContext;
  kept: RefObject<KeptScroll | null>;
};

/**
 * Every thread's turns, through this one component in both modes (Phase 8, M9). Under
 * `VIRTUALIZE_MIN_TURNS` turns every turn is mounted in flow; from there on only the turns near
 * the viewport, plus the last (possibly running) one, with the wrapper's positioning style the
 * only difference. The list element, each turn's wrapper (`data-turn-key`, keyed by the turn id)
 * and the `Turn` inside stay the same elements across the switch, so the running turn is never
 * remounted. The virtualizer runs in both modes and the wrappers are measured from the DOM all
 * along, so at the switch every mounted turn already has its real size, never the estimate.
 */
function Turns({ threadId, agentLabel, turns, virtual, visible, ctx, kept }: ListProps) {
  const virtualRef = useRef(virtual);
  virtualRef.current = virtual;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const listRef = useRef<HTMLDivElement>(null);
  const count = turns.length;
  // On the first commit the list's layout effects run before the scroll element's ref is
  // attached (children commit first), so until then the list finds it by its marker class.
  const scrollElement = useCallback(
    (): HTMLElement | null =>
      ctx.scrollRef.current ??
      listRef.current?.closest<HTMLElement>(`.${TURN_SCROLL_CLASS}`) ??
      null,
    [ctx.scrollRef],
  );

  // Declared before the virtualizer, so its layout effects see the jumped position. History that
  // arrives in bulk (the open, a replay chunk) is not animated through: a reader following the
  // bottom is put there at once. A single new turn is left to the smooth follow.
  const counted = useRef(0);
  useLayoutEffect(() => {
    const grew = count - counted.current;
    counted.current = count;
    if (virtualRef.current && grew > 1 && visible && !ctx.state.escapedFromLock)
      toBottom(scrollElement());
  }, [count, visible, ctx, scrollElement]);

  const getItemKey = useCallback((i: number) => turns[i]!.turnId, [turns]);
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const last = range.count - 1;
    if (last >= 0 && indexes.at(-1) !== last) indexes.push(last);
    return indexes;
  }, []);
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: scrollElement,
    estimateSize: () => ESTIMATED_TURN_PX,
    overscan: TURN_OVERSCAN,
    getItemKey,
    rangeExtractor,
    // Opening at the end: the first render already holds the last turns, not the first ones.
    initialOffset: () => {
      const el = ctx.scrollRef.current;
      return el !== null && ctx.state.escapedFromLock ? el.scrollTop : count * ESTIMATED_TURN_PX;
    },
  });

  // A measured height above the viewport shifts the view to keep the reader's turn still: the
  // virtualizer's own default, which runs while this predicate reads `undefined`. Never in flow
  // mode (the browser anchors the scroll there, and an adjustment would be a second one), never while
  // following the bottom, though: `use-stick-to-bottom` pins the bottom then, and an adjustment
  // written from the virtualizer's last-seen offset lands behind its animation, reads as a scroll
  // up and breaks the follow. A getter, so the choice is made at each measurement.
  const adjustHooked = useRef(false);
  if (!adjustHooked.current) {
    adjustHooked.current = true;
    Object.defineProperty(virtualizer, "shouldAdjustScrollPositionOnItemSizeChange", {
      configurable: true,
      get: () => (ctx.state.isAtBottom || !virtualRef.current ? NEVER_ADJUST : undefined),
    });
  }

  // A scroll up that is not a wheel (the scrollbar, keys) escapes `use-stick-to-bottom` only in a
  // timer that skips any scroll made while the content resized, and here the turns scrolled into
  // view are measured (resized) at once, so the follow would pull the reader back down. Nothing
  // else moves this list up while it follows the bottom (adjustments are off then, and a shrink
  // lowers `scrollHeight`), so such a scroll is the reader's own and escapes at once.
  useEffect(() => {
    const el = ctx.scrollRef.current;
    if (el === null) return;
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    const onScroll = (): void => {
      const { scrollTop, scrollHeight } = el;
      if (
        virtualRef.current &&
        ctx.state.isAtBottom &&
        el.isConnected &&
        scrollTop < lastTop &&
        scrollHeight >= lastHeight
      )
        ctx.stopScroll();
      lastTop = scrollTop;
      lastHeight = scrollHeight;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [ctx.scrollRef, ctx.state, ctx.stopScroll]);

  // Settling (see `SETTLE_MAX_MS`): from the mount, and again from every re-show.
  const settleUntil = useRef(0);
  const settleFrame = useRef<number | null>(null);
  const followingBottom = useCallback(
    (): boolean => visible && ctx.state.isAtBottom && !ctx.state.escapedFromLock,
    [visible, ctx],
  );
  const pin = useCallback((): void => {
    const el = scrollElement();
    if (el === null || !el.isConnected || el.clientHeight === 0) return;
    const bottom = el.scrollHeight - el.clientHeight;
    // Through the library's setter, so its scroll handler does not read this as the reader's own scroll.
    if (el.scrollTop < bottom) ctx.state.scrollTop = bottom;
  }, [ctx, scrollElement]);
  const settle = useCallback((): void => {
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    settleUntil.current = performance.now() + SETTLE_MAX_MS;
    let lastHeight = -1;
    let quiet = 0;
    const tick = (): void => {
      settleFrame.current = null;
      if (!followingBottom()) {
        settleUntil.current = 0;
        return;
      }
      pin();
      const el = scrollElement();
      // A detached panel has no layout yet: it is not quiet, it is not there.
      const height = el !== null && el.isConnected && el.clientHeight > 0 ? el.scrollHeight : -1;
      quiet = height !== -1 && height === lastHeight ? quiet + 1 : 0;
      lastHeight = height;
      if (quiet >= SETTLE_QUIET_FRAMES || performance.now() >= settleUntil.current) {
        settleUntil.current = 0;
        return;
      }
      settleFrame.current = requestAnimationFrame(tick);
    };
    settleFrame.current = requestAnimationFrame(tick);
  }, [followingBottom, pin, scrollElement]);
  useEffect(() => {
    // A list that starts in flow has nothing to settle: its turns are all measured.
    if (virtualRef.current) settle();
    return () => {
      if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
      settleFrame.current = null;
    };
    // Once per mount; re-shows start their own settle below.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Every commit while settling (a measurement re-render moves the bottom): pinned before paint.
  useLayoutEffect(() => {
    if (virtualRef.current && settleUntil.current > 0 && followingBottom()) pin();
  });

  // The flip from flow to virtual (the 40th turn): the turns mounted in flow were measured at
  // whatever size they had rendered, a never-reached one at its `content-visibility` placeholder,
  // and virtual mode renders them in full, so a reader following the bottom is pinned there
  // at once and for the remeasure burst that follows, never left to the smooth follow.
  const wasVirtual = useRef(virtual);
  const turnsBefore = useRef(count);
  useLayoutEffect(() => {
    // An open is not a flip: the list is empty while the history loads, then arrives in bulk.
    const flipped = virtual && !wasVirtual.current && turnsBefore.current > 0;
    wasVirtual.current = virtual;
    turnsBefore.current = count;
    // The send that makes the 40th turn starts the smooth follow, so `isAtBottom` may already be
    // false here: a reader who has not escaped the lock is following the bottom all the same.
    if (!flipped || !visible || ctx.state.escapedFromLock) return;
    pin();
    settle();
    guardFlipFollow();
  });
  // Re-laying the list out at the flip lowers `scrollHeight` for a moment, and the clamped scroll
  // reads to `use-stick-to-bottom` as the reader scrolling up: it would drop the follow and the
  // stream would grow below the view (measured: 36 px more below the bottom every line). For
  // `SETTLE_MAX_MS` (and while a turn streams after it) the lock is kept and the bottom re-pinned each frame, unless the reader
  // themselves wheels, touches, clicks or presses a key.
  const flipGuard = useRef<(() => void) | null>(null);
  useEffect(() => () => flipGuard.current?.(), []);
  function guardFlipFollow(): void {
    flipGuard.current?.();
    const el = scrollElement();
    if (el === null) return;
    const until = performance.now() + SETTLE_MAX_MS;
    let frame = 0;
    const readerInput = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = (): void => {
      cancelAnimationFrame(frame);
      for (const type of readerInput) el.removeEventListener(type, stop);
      flipGuard.current = null;
    };
    for (const type of readerInput) el.addEventListener(type, stop, { passive: true });
    flipGuard.current = stop;
    const tick = (): void => {
      // Past the settle window the guard lasts while a turn streams: the library does not take
      // the follow back on its own after the flip (measured: it stayed dropped to the end).
      if (performance.now() >= until && turnsRef.current.at(-1)?.state !== "running") return stop();
      ctx.state.escapedFromLock = false;
      pin();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  useReshow(ctx, visible, kept, (restored) => {
    // Detaching the panel made the virtualizer drop its size observers for the mounted turns,
    // in flow mode as well (it runs in both); the same nodes are still mounted, so they are
    // observed (and measured) again, or their sizes would go stale before the switch.
    const list = listRef.current;
    if (list !== null)
      for (const node of list.querySelectorAll<HTMLElement>(":scope > [data-index]"))
        virtualizer.measureElement(node);
    // Following the bottom on a re-show of a list in flow is left to `use-stick-to-bottom`.
    if (!virtualRef.current) return;
    if (!restored) {
      toBottom(scrollElement());
      settle();
    }
  });

  // In flow the wrappers never depend on a measurement, so a scroll or a resize re-renders none.
  const inFlow = useMemo(
    () =>
      virtual ? null : (
        <>
          {turns.map((turn, index) => (
            <div
              key={turn.turnId}
              data-turn-key={turn.turnId}
              data-index={index}
              ref={virtualizer.measureElement}
              className={cn("w-full", index < turns.length - 1 && "pb-8")}
            >
              <Turn threadId={threadId} turn={turn} agentLabel={agentLabel} />
            </div>
          ))}
        </>
      ),
    [virtual, turns, threadId, agentLabel, virtualizer.measureElement],
  );
  return (
    <div
      ref={listRef}
      data-virtual-turns={virtual ? "" : undefined}
      aria-live={virtual ? "off" : undefined}
      className="relative w-full"
      style={virtual ? { height: virtualizer.getTotalSize() } : undefined}
    >
      {virtual
        ? virtualizer.getVirtualItems().map((item) => {
            const turn = turns[item.index]!;
            return (
              <div
                key={item.key}
                data-turn-key={turn.turnId}
                data-index={item.index}
                ref={virtualizer.measureElement}
                role="article"
                aria-setsize={count}
                aria-posinset={item.index + 1}
                // The log itself is not live here, or turns mounted by scrolling up would be read out
                // as new. Only the last turn, where new and streaming text lands, is announced.
                aria-live={item.index === count - 1 ? "polite" : undefined}
                // The list's 32 px gap between turns, inside each measured item.
                className={cn("absolute top-0 left-0 w-full", item.index < count - 1 && "pb-8")}
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <Turn threadId={threadId} turn={turn} agentLabel={agentLabel} />
              </div>
            );
          })
        : inFlow}
    </div>
  );
}

/**
 * A thread's turns. Under `VIRTUALIZE_MIN_TURNS` turns every turn is in flow; from there on only
 * the turns near the viewport are mounted (and a thread that crossed it stays virtualized).
 */
export function TurnList({
  threadId,
  agentLabel,
  visible,
}: {
  threadId: string;
  agentLabel: string;
  visible: boolean;
}) {
  const { view, dropped } = useThread(threadId, visible);
  // While hidden the turns shown stay frozen, so no markdown is rendered into a detached tree.
  // The stream is released after `STREAM_RELEASE_DELAY_MS` hidden; showing the panel resumes
  // it from the last folded seq and catches up. A hidden tab told to let go of its view (the
  // hidden-tab byte budget) unmounts its turns too, and replays them when shown again.
  const shown = useRef(view.turns);
  if (visible || dropped) shown.current = view.turns;
  const turns = shown.current;
  const virtualized = useRef(false);
  if (turns.length >= VIRTUALIZE_MIN_TURNS) virtualized.current = true;
  const ctx = useStickToBottomContext();
  const kept = useKeptScroll(ctx, visible);
  // The place kept for a re-show belongs to turns that are gone: a dropped tab comes back at the bottom.
  useLayoutEffect(() => {
    if (!dropped) return;
    kept.current = null;
    if (!ctx.state.escapedFromLock) return;
    ctx.state.escapedFromLock = false;
    void ctx.scrollToBottom("instant");
  }, [dropped, kept, ctx]);
  const props: ListProps = {
    threadId,
    agentLabel,
    turns,
    virtual: virtualized.current,
    visible,
    ctx,
    kept,
  };
  return <Turns {...props} />;
}
