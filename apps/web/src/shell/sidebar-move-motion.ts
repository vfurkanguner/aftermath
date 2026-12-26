import { Component, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { motionAllowed } from "@/motion/reduced";
import { MOTION_BASE_MS, MOTION_EASING } from "@/motion/tokens";
import { beforeDragChange, useThreadDrag } from "./sidebar-pin-drag";

/** More rows than this new at once is a list that loaded or was unfiltered, not something that happened in it. */
const MAX_NEW = 3;

/** Where every `data-move` element of the list stands now, one still on its way included. */
const tops = (list: HTMLElement): Map<string, { readonly el: HTMLElement; readonly top: number }> => {
  const from = list.getBoundingClientRect().top;
  const out = new Map<string, { el: HTMLElement; top: number }>();
  for (const el of list.querySelectorAll<HTMLElement>("[data-move]")) {
    if (el.offsetParent !== null) out.set(el.dataset["move"]!, { el, top: el.getBoundingClientRect().top - from });
  }
  return out;
};

interface Mover {
  /** The rows as they stand, before they move. */
  readonly measure: () => void;
  /** Slides them from there to where they are now. Nothing without a `measure` before it. */
  readonly play: () => void;
}
const movers = new Set<Mover>();

/**
 * The rows and headings under `ref` slide to their new places as a thread is moved by hand, or as
 * the list sorts itself (`OrderMotion`), from wherever they are, so a change on the way does not
 * jump. Instant under reduced motion.
 */
export function useMoveMotion(ref: RefObject<HTMLElement | null>): void {
  const drag = useThreadDrag();
  const mover = useRef<Mover | null>(null);
  useEffect(() => {
    let before: ReturnType<typeof tops> | null = null;
    const running = new Map<HTMLElement, Animation>();
    const own: Mover = {
      measure: () => {
        before = ref.current === null || !motionAllowed() ? null : tops(ref.current);
      },
      play: () => {
        const was = before;
        before = null;
        if (was === null || ref.current === null) return;
        for (const animation of running.values()) animation.cancel();
        running.clear();
        const now = tops(ref.current);
        const fadeNew = [...now.keys()].filter((id) => !was.has(id)).length <= MAX_NEW;
        for (const [id, { el, top }] of now) {
          const old = was.get(id);
          const by = old === undefined ? 0 : old.top - top;
          if (old === undefined ? !fadeNew : Math.abs(by) < 0.5) continue;
          const animation = el.animate(old === undefined ? [{ opacity: 0 }, { opacity: 1 }] : [{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: MOTION_BASE_MS, easing: MOTION_EASING });
          running.set(el, animation);
          animation.onfinish = () => {
            if (running.get(el) === animation) running.delete(el);
          };
        }
      },
    };
    mover.current = own;
    movers.add(own);
    const off = beforeDragChange(own.measure);
    return () => {
      off();
      movers.delete(own);
      mover.current = null;
    };
  }, [ref]);
  useLayoutEffect(() => mover.current?.play(), [drag]);
}

interface OrderProps {
  /** The rows' ids as shown. */
  readonly order: string;
  /** What the owner chose the list by (workspace, sort, filters): a new choice shows at once. */
  readonly by: string;
}

/**
 * Tells `useMoveMotion` that a list is about to stand in another order. A class, because only
 * `getSnapshotBeforeUpdate` runs after React knows and before the page changes: nothing is
 * measured until a row really moves.
 */
export class OrderMotion extends Component<OrderProps> {
  override getSnapshotBeforeUpdate(prev: OrderProps): null {
    if (prev.order !== this.props.order && prev.by === this.props.by) for (const m of movers) m.measure();
    return null;
  }
  override componentDidUpdate(): void {
    for (const m of movers) m.play();
  }
  override render(): null {
    return null;
  }
}
