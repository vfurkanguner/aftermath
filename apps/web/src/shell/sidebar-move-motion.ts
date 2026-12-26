import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { beforeDragChange, useThreadDrag } from "./sidebar-pin-drag";

const MS = 180;
const EASING = "cubic-bezier(0.2, 0, 0, 1)";

const reduced = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where every `data-move` element of the list stands now, one still on its way included. */
const tops = (list: HTMLElement): Map<string, { readonly el: HTMLElement; readonly top: number }> => {
  const from = list.getBoundingClientRect().top;
  const out = new Map<string, { el: HTMLElement; top: number }>();
  for (const el of list.querySelectorAll<HTMLElement>("[data-move]")) {
    if (el.offsetParent !== null) out.set(el.dataset["move"]!, { el, top: el.getBoundingClientRect().top - from });
  }
  return out;
};

/**
 * The rows and headings under `ref` slide to their new places as a thread is moved by hand, from
 * wherever they are, so a change on the way does not jump. Instant under reduced motion.
 */
export function useMoveMotion(ref: RefObject<HTMLElement | null>): void {
  const drag = useThreadDrag();
  const before = useRef<ReturnType<typeof tops> | null>(null);
  const running = useRef(new Map<HTMLElement, Animation>());
  useEffect(
    () =>
      beforeDragChange(() => {
        before.current = ref.current === null || reduced() ? null : tops(ref.current);
      }),
    [ref],
  );
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (was === null || ref.current === null) return;
    for (const animation of running.current.values()) animation.cancel();
    running.current.clear();
    for (const [id, { el, top }] of tops(ref.current)) {
      const old = was.get(id);
      const by = old === undefined ? 0 : old.top - top;
      if (old !== undefined && Math.abs(by) < 0.5) continue;
      const animation = el.animate(old === undefined ? [{ opacity: 0 }, { opacity: 1 }] : [{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: MS, easing: EASING });
      running.current.set(el, animation);
      animation.onfinish = () => {
        if (running.current.get(el) === animation) running.current.delete(el);
      };
    }
  }, [drag, ref]);
}
