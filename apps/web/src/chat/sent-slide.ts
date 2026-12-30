import { useCallback, useLayoutEffect, useRef } from "react";
import type { useStickToBottomContext } from "use-stick-to-bottom";
import { motionAllowed } from "@/motion/reduced";
import { MOTION_EASING, MOTION_TRAVEL_MS } from "@/motion/tokens";

/** What was sent shows within this long; later it is news like any other. */
const SHOWS_WITHIN_MS = 5_000;

/**
 * The chat makes room for a message just sent in one movement: the view is at its new bottom at
 * once, and what is in it slides up there from where it stood. The scroll itself is not animated:
 * the follow would write over it, and a row that changes on the way (the message becoming its turn)
 * slides on with the others. The reader's own wheel leaves the view alone; the composer that gets
 * shorter as it empties does not (the browser moves the view back for it, which the follow takes for
 * the reader scrolling up). `rows`: how many messages and turns there are. Returns what a send calls,
 * before its message is drawn; `slides`: false puts the view there at once.
 */
export function useSentSlide(ctx: ReturnType<typeof useStickToBottomContext>, rows: number, visible: boolean): (slides: boolean) => void {
  const from = useRef<{ top: number; left: boolean; readonly slides: boolean; readonly at: number } | null>(null);
  const running = useRef<ReadonlyArray<Animation>>([]);
  const last = useRef(rows);
  // The refs are the same for the list's life; `ctx` is a new object whenever the follow changes, which must not end a slide.
  const { contentRef, scrollRef } = ctx;
  const stop = useCallback(() => {
    for (const a of running.current) a.cancel();
    running.current = [];
    contentRef.current?.style.removeProperty("overflow");
  }, [contentRef]);
  useLayoutEffect(
    () => () => {
      from.current = null;
      stop();
    },
    [stop],
  );
  useLayoutEffect(() => {
    const grew = rows > last.current;
    last.current = rows;
    const start = from.current;
    if (!grew || start === null) return;
    from.current = null;
    if (!visible || performance.now() - start.at > SHOWS_WITHIN_MS) return;
    // Once the composer has its new height too, still before the paint.
    queueMicrotask(() => {
      const el = ctx.scrollRef.current;
      const content = ctx.contentRef.current;
      if (el === null || content === null || el.clientHeight === 0 || start.left) return;
      stop();
      ctx.state.escapedFromLock = false;
      void ctx.scrollToBottom("instant");
      // The follow's own bottom, a pixel short of the last: it would step back to it.
      ctx.state.scrollTop = el.scrollHeight - 1 - el.clientHeight;
      const by = start.top - content.getBoundingClientRect().top;
      if (!start.slides || by < 1 || by > el.clientHeight) return;
      // What is still below its place would count as more to scroll to.
      content.style.overflow = "clip";
      const slides = [...content.children].map((row) => row.animate([{ translate: `0 ${by}px` }, { translate: "0 0" }], { duration: MOTION_TRAVEL_MS, easing: MOTION_EASING }));
      running.current = slides;
      void Promise.all(slides.map((s) => s.finished)).then(
        () => {
          if (running.current === slides) stop();
        },
        () => undefined,
      );
    });
  }, [rows, visible, ctx, stop]);
  return useCallback((slides) => {
    const start = { top: 0, left: false, slides: slides && motionAllowed(), at: performance.now() };
    from.current = start;
    scrollRef.current?.addEventListener("wheel", () => (start.left = true), { once: true, passive: true });
    // Where it was last seen, until the message shows: the composer may get shorter, or the view move, before that.
    const look = (): void => {
      const content = contentRef.current;
      if (from.current !== start || content === null) return;
      if (performance.now() - start.at > SHOWS_WITHIN_MS) {
        from.current = null;
        return;
      }
      // On its way already: from where it is seen now.
      const moved = content.firstElementChild === null ? 0 : Number.parseFloat(getComputedStyle(content.firstElementChild).translate.split(" ")[1] ?? "0");
      start.top = content.getBoundingClientRect().top + moved;
      requestAnimationFrame(look);
    };
    look();
  }, [contentRef, scrollRef]);
}
