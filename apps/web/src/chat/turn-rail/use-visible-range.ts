import type { Virtualizer } from "@tanstack/react-virtual";
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { clearVisibleRange, publishVisibleRange } from "./active-turn";
import { countObserver } from "./diagnostics";

/*
 * Publishes a turn list's visible range to the active-turn store (phase 10, spec §11.7). Called
 * once, from the turn list's `Turns`. With a virtualizer the range is the virtualizer's own,
 * read in a layout effect of the list's render — which already runs on every range change and
 * every `isScrolling` flip — so no scroll listener and no new subscription are added. A list in
 * flow (under `VIRTUALIZE_MIN_TURNS`) has no range: one `IntersectionObserver` over its
 * `[data-turn-key]` wrappers stands in, disconnected on unmount and on the flip to virtual.
 */

/** The view counts as at the bottom within this many pixels. */
const AT_BOTTOM_SLACK_PX = 1;

/**
 * `use-stick-to-bottom`'s `scrollRef.current` is `undefined` until its scroller's ref attaches
 * (the list's first layout effects run before that, e.g. on the first send from a draft) and
 * `null` after it detaches: neither is at the bottom.
 */
const isAtBottom = (el: HTMLElement | null | undefined): boolean =>
  el != null && el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_SLACK_PX;

const indexOf = (el: Element): number => Number(el.getAttribute("data-index") ?? -1);

/** Generic over the item element type: the turn list's virtualizer measures `HTMLElement`s. */
export function useVisibleRangePublisher<Item extends Element = Element>(
  threadId: string,
  virtualizer: Virtualizer<HTMLElement, Item> | null,
  list: RefObject<HTMLElement | null>,
): void {
  const ctx = useStickToBottomContext();
  // Read so `use-stick-to-bottom`'s own verdict changes re-run the layout effect below.
  const stuck = ctx.isAtBottom;
  /** In flow: the wrappers the observer sees, and whether each intersects. */
  const seen = useRef(new Map<Element, boolean>());
  const observer = useRef<IntersectionObserver | null>(null);
  const flow = virtualizer === null;

  const publishFlow = (inCommit: boolean): void => {
    let first = -1;
    let last = -1;
    for (const [el, on] of seen.current) {
      if (!on) continue;
      const index = indexOf(el);
      if (index < 0) continue;
      if (first < 0 || index < first) first = index;
      if (index > last) last = index;
    }
    publishVisibleRange(threadId, first, last, isAtBottom(ctx.scrollRef.current), inCommit);
  };
  const publishFlowRef = useRef(publishFlow);
  publishFlowRef.current = publishFlow;

  // The in-flow observer: created once per flow period and per thread.
  useEffect(() => {
    if (!flow) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) seen.current.set(entry.target, entry.isIntersecting);
        publishFlowRef.current(false);
      },
      // Before the scroller attaches, the viewport stands in.
      { root: ctx.scrollRef.current ?? null },
    );
    observer.current = io;
    countObserver(1);
    for (const el of list.current?.querySelectorAll(":scope > [data-turn-key]") ?? []) {
      seen.current.set(el, false);
      io.observe(el);
    }
    return () => {
      io.disconnect();
      observer.current = null;
      seen.current.clear();
      countObserver(-1);
    };
    // `ctx.scrollRef` and `list` are stable refs.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [flow, threadId]);

  useEffect(() => () => clearVisibleRange(threadId), [threadId]);

  const lastPublished = useRef<string>("");

  // Sync the virtualizer's range or newly-mounted flow wrappers without forcing layout on every
  // streaming text delta when neither the range, bottom-stick state, nor turn count changed.
  useLayoutEffect(() => {
    if (virtualizer !== null) {
      const range = virtualizer.range;
      if (range === null) return;
      const scroller = virtualizer.scrollElement ?? ctx.scrollRef.current ?? null;
      const key = `v:${threadId}:${range.startIndex}:${range.endIndex}:${stuck ? 1 : 0}:${scroller !== null ? 1 : 0}`;
      if (key === lastPublished.current) return;
      lastPublished.current = key;
      publishVisibleRange(threadId, range.startIndex, range.endIndex, isAtBottom(scroller), true);
      return;
    }
    const container = list.current;
    const childCount = container?.childElementCount ?? 0;
    const lastTurnKey = container?.lastElementChild?.getAttribute("data-turn-key") ?? "";
    const io = observer.current;
    const scrollerReady = ctx.scrollRef.current != null ? 1 : 0;
    const key = `f:${threadId}:${childCount}:${lastTurnKey}:${stuck ? 1 : 0}:${io !== null ? 1 : 0}:${scrollerReady}`;
    if (key === lastPublished.current) return;
    lastPublished.current = key;
    if (io !== null && container !== null) {
      // Observe new wrappers (observing one twice is a no-op), forget detached ones.
      for (const el of container.querySelectorAll(":scope > [data-turn-key]")) {
        if (seen.current.has(el)) continue;
        seen.current.set(el, false);
        io.observe(el);
      }
      for (const el of seen.current.keys()) {
        if (el.isConnected) continue;
        io.unobserve(el);
        seen.current.delete(el);
      }
    }
    publishFlowRef.current(true);
  });
  void stuck;
}
