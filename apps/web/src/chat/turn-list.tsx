import { type CommandSource, parseCommand } from "@aftermath/contracts";
import type { TurnView } from "@/data/thread-view";
import { useThreadCommandNames } from "@/data/composer-commands";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { useThread } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { isMutatingLayout, registerLayoutScrollParticipant } from "@/dock/layout-scroll-guard";
import { defaultRangeExtractor, type Range, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { memo, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { clearReveal, READER_JUMP_EVENT, useRevealRequest } from "./reveal";
import { ThreadCloudCard } from "./cloud-card";
import { LeavingMessages } from "./leaving-messages";
import { onMessageSent } from "./sent-signal";
import { useSentSlide } from "./sent-slide";
import { leavingOf, useLeaving } from "./leaving";
import { motionAllowed } from "@/motion/reduced";
import { REVEAL_FLASH_MS } from "@/motion/tokens";
import { releaseTurns, trackTurns, useBornLive } from "@/motion/use-born-live";
import { Turn } from "./turn";
import { groupLoopTurns } from "./loop-collapse";
import { turnEndMarker } from "./turn-end";
import { turnLabels } from "./turn-labels";
import { useVisibleRangePublisher } from "./turn-rail/use-visible-range";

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

/**
 * Marks a virtual-mode turn wrapper whose content has rendered in full and been measured. A
 * turn mounted outside the viewport (the overscan, or the turns kept at the flip from flow) keeps
 * its `content-visibility: auto` until it is promoted, one per frame, nearest the viewport first;
 * until then its measured size is the one the virtualizer already had, never the 600 px
 * placeholder the browser reports for skipped content. See `styles.css`.
 */
export const TURN_MEASURED_ATTR = "data-turn-measured";
/**
 * The size `styles.css` gives a skipped turn that has never rendered (`contain-intrinsic-size:
 * auto 600px`). A measurement of exactly this is the browser's placeholder, not the turn.
 */
const PLACEHOLDER_TURN_PX = 600;
/** Within this of the bottom a reader counts as at the bottom (`use-stick-to-bottom`'s own threshold). */
const NEAR_BOTTOM_PX = 70;
/**
 * A view that moved up this soon after the content changed size, with no input from the reader for
 * `READER_INPUT_MS`, was moved by the layout: a measured turn shrinks the list for a moment, the
 * browser clamps the scroll, and the next turn grows it back before the scroll event is read. It
 * is not the reader leaving the bottom.
 */
const LAYOUT_NOISE_MS = 150;
/** A wheel, touch, key or pointer press this recent explains a scroll (momentum scrolls keep sending wheels). */
const READER_INPUT_MS = 1_000;
/** Whether a wheel up over `from` moves `list`, not a block inside it that can still scroll up itself. */
const wheelsList = (from: EventTarget | null, list: HTMLElement): boolean => {
  for (let at = from instanceof Element ? from : null; at !== null && at !== list; at = at.parentElement) {
    if (at.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(at).overflowY)) return false;
  }
  return list.scrollTop > 0;
};
/** The keys that scroll. Typing in the composer is not the reader moving the chat. */
const SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const isScrollKey = (e: KeyboardEvent): boolean => {
  if (!SCROLL_KEYS.has(e.key)) return false;
  const at = e.target;
  const typing = at instanceof HTMLElement && (at.isContentEditable || at.matches("input, textarea"));
  return !typing || e.key === "PageUp" || e.key === "PageDown";
};
/** The guard that keeps the follow after the flip lets go when the view moves up by more than this. */
const GUARD_RELEASE_UP_PX = 1;

/** WeakMap-cached check for whether a turn's prompt starts with a slash command. */
const turnSlashCache = new WeakMap<TurnView, boolean>();
const turnHasSlashCommand = (turn: TurnView): boolean => {
  const cached = turnSlashCache.get(turn);
  if (cached !== undefined) return cached;
  const hit = turn.userText.includes("/") && parseCommand(turn.userText) !== null;
  turnSlashCache.set(turn, hit);
  return hit;
};

/**
 * Only the thread's last turn offers Retry, when its end marker does (`turnEndMarker`: an error, a
 * restart, the watchdog or no reply; never the owner's own Stop). A turn that replied is never
 * retryable, whatever follows it: its prop does not change when a new turn is appended, so it
 * does not re-render (phase 4b).
 */
const isRetryable = (turn: TurnView, isLast: boolean): boolean =>
  isLast && turn.userText !== "" && turnEndMarker(turn)?.retry === true;

type StickContext = ReturnType<typeof useStickToBottomContext>;

/**
 * A turn, with the one-time enter of a turn born live (`useBornLive`). The wrapper is always
 * present, so a turn never changes shape between renders; history and remounts carry no class.
 */
const LiveTurn = memo(function LiveTurn({
  threadId,
  turn,
  agentLabel,
  flashed,
  retryable,
  showAgent,
  showAccount,
  knownCommands,
}: {
  threadId: string;
  turn: TurnView;
  agentLabel: string;
  flashed: boolean;
  /** Only a failed, last turn (whose account is still there) offers a Retry. */
  retryable: boolean;
  /** Which of the agent's and the account's labels the turn shows (`turnLabels`). */
  showAgent: boolean;
  showAccount: boolean;
  /** AFT-620: the thread's catalog names; only these render as command chips. */
  knownCommands: ReadonlyMap<string, CommandSource>;
}) {
  // One whose message stood here while it was on its way takes its place as it is.
  const [stood] = useState(() => leavingOf(threadId).some((m) => !m.queued && m.text === turn.userText));
  const born = useBornLive(turn.turnId) && !stood;
  return (
    <div
      className={cn(born && "am-enter", flashed && "am-flash")}
      data-testid={flashed ? "turn-revealed" : undefined}
    >
      <Turn
        threadId={threadId}
        turn={turn}
        agentLabel={agentLabel}
        retryable={retryable}
        showAgent={showAgent}
        showAccount={showAccount}
        knownCommands={knownCommands}
      />
    </div>
  );
});

/** A chat with nothing to paint yet shows its skeleton only past this, so a quick load never flashes it. */
export const SKELETON_DELAY_MS = 150;

/** `on`, once it has stayed true for `ms`; false at once when it turns false. */
function useDelayed(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) {
      setLate(false);
      return;
    }
    const timer = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && late;
}

/** A few message rows in theme tokens, while a chat not yet loaded has nothing to paint. */
function TurnsSkeleton() {
  return (
    <div data-testid="chat-skeleton" aria-hidden="true" className="flex w-full flex-col gap-8">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex flex-col gap-3 motion-safe:animate-pulse">
          <div className="ml-auto h-9 w-2/5 rounded-xl bg-surface-2" />
          <div className="h-3 w-11/12 rounded bg-surface-2" />
          <div className="h-3 w-4/5 rounded bg-surface-2" />
          <div className="h-3 w-3/5 rounded bg-surface-2" />
        </div>
      ))}
    </div>
  );
}

/** Where the reader was when the panel was last shown: escaped up to `top`, or following the bottom. */
type KeptScroll = {
  top: number;
  escaped: boolean;
  /** The first turn in view and how far its top was from the view's: what a re-show puts back. */
  anchor?: ScrollAnchor | null;
};
type ScrollAnchor = { key: string; offset: number };

const anchorOf = (el: HTMLElement): ScrollAnchor | null => {
  const top = el.getBoundingClientRect().top;
  for (const node of el.querySelectorAll<HTMLElement>("[data-turn-key]")) {
    const box = node.getBoundingClientRect();
    if (box.bottom > top) return { key: node.dataset.turnKey ?? "", offset: box.top - top };
  }
  return null;
};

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
        // A detached (hidden) panel or a pane mid-layout-reparent reads as scrolled to 0: never keep that.
        if (!shown.current || !el.isConnected || el.clientHeight === 0 || isMutatingLayout()) return;
        const escaped = !ctx.state.isAtBottom;
        kept.current = { top: el.scrollTop, escaped, anchor: escaped ? anchorOf(el) : null };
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
  /** The list's own writer (`useLibraryWritesGate`'s): the restore is the list's move, never dropped by the gate. */
  write: (top: number) => void,
  /** Before anything is measured or scrolled: the turns get back the sizes the detach lost. */
  onBeforeRestore: () => void,
  onShow: (restored: boolean) => void,
) {
  const before = useRef(onBeforeRestore);
  before.current = onBeforeRestore;
  const writeRef = useRef(write);
  writeRef.current = write;
  const wasVisible = useRef(visible);
  const latest = useRef(onShow);
  latest.current = onShow;
  useLayoutEffect(() => {
    const reshown = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!reshown) return;
    before.current();
    const saved = kept.current;
    let restored = false;
    if (saved !== null && saved.escaped && ctx.scrollRef.current !== null) {
      // Through the list's own writer: the library's setter (its scroll handler does not read this
      // as the reader's own scroll), past the write gate, which drops only the library's writes.
      writeRef.current(saved.top);
      // The turn they were reading, not only the number: heights above it may have changed (the
      // window was resized meanwhile).
      const el = ctx.scrollRef.current;
      const { anchor } = saved;
      const node = anchor ? el.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(anchor.key)}"]`) : null;
      if (anchor && node !== null) {
        const off = node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(off) >= 1) writeRef.current(el.scrollTop + off);
      }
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
  knownCommands: ReadonlyMap<string, CommandSource>;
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
/**
 * Gates `use-stick-to-bottom`'s own writes to `ctx.state.scrollTop`: while `held()` is true they are
 * dropped (the list owns the position then). Returns the list's own writer, which goes through the
 * library's setter (so its scroll handler does not read the move as the reader's) and is never
 * dropped. The gate is installed in a layout effect (never during render, so a render React throws
 * away installs nothing), before any later layout effect of the same component writes, and the
 * original accessor is restored when the state object changes or the list unmounts.
 */
function useLibraryWritesGate(ctx: StickContext, held: () => boolean): (top: number) => void {
  const heldRef = useRef(held);
  heldRef.current = held;
  const state = ctx.state as unknown as object;
  const original = useRef<{ state: object; desc: PropertyDescriptor } | null>(null);
  useLayoutEffect(() => {
    let proto: object | null = state;
    let desc: PropertyDescriptor | undefined;
    while (proto !== null && desc === undefined) {
      desc = Object.getOwnPropertyDescriptor(proto, "scrollTop");
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    if (desc?.set === undefined || desc.get === undefined) return;
    const { get, set } = desc;
    // An own property is the gate of an earlier install on this object: put back what it shadowed.
    const ownBefore = Object.getOwnPropertyDescriptor(state, "scrollTop");
    original.current = { state, desc };
    Object.defineProperty(state, "scrollTop", {
      configurable: true,
      enumerable: desc.enumerable ?? true,
      get,
      set(top: number) {
        if (heldRef.current()) return;
        set.call(this, top);
      },
    });
    return () => {
      if (ownBefore !== undefined) Object.defineProperty(state, "scrollTop", { ...ownBefore, configurable: true });
      else delete (state as Record<string, unknown>).scrollTop;
      if (original.current?.state === state) original.current = null;
    };
  }, [state]);
  return useCallback(
    (top: number) => {
      const set = original.current?.desc.set;
      if (set !== undefined) set.call(ctx.state, top);
      else ctx.state.scrollTop = top;
    },
    [ctx.state],
  );
}

function Turns({ threadId, agentLabel, turns, virtual, visible, ctx, kept, knownCommands }: ListProps) {
  // Before any turn renders: which of them are born live (see `use-born-live.ts`).
  trackTurns(threadId, turns);
  // A reveal in progress (Spotlight or the turn rail asked for a turn): the bottom pin yields
  // to it for the length of the flash, and the flashed turn carries `am-flash`.
  const revealing = useRef(false);
  const [flashed, setFlashed] = useState<string | null>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const layoutSnapRef = useRef<{ top: number; following: boolean } | null>(null);
  const virtualRef = useRef(virtual);
  virtualRef.current = virtual;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  // True while the commit that flips a populated list from flow to virtual is rendered: only
  // the turns kept across it are promoted in stages (see `TURN_MEASURED_ATTR`).
  const wasVirtual = useRef(virtual);
  const turnsBefore = useRef(turns.length);
  const flipping = useRef(false);
  flipping.current = virtual && !wasVirtual.current && turnsBefore.current > 0;
  // The range settles over the frames after the flip, and the turns it mounts then are the flip's
  // too: they wait their turn as well.
  const stageUntil = useRef(0);
  if (flipping.current) stageUntil.current = performance.now() + SETTLE_MAX_MS;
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
    if (grew > 1 && visible && !ctx.state.escapedFromLock && !revealing.current)
      toBottom(scrollElement());
  }, [count, visible, ctx, scrollElement]);

  const getItemKey = useCallback((i: number) => turns[i]!.turnId, [turns]);
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const last = range.count - 1;
    if (last >= 0 && indexes.at(-1) !== last) indexes.push(last);
    return indexes;
  }, []);
  // Virtual mode sizes a wrapper only once its content has rendered (see `TURN_MEASURED_ATTR`).
  // A skipped one keeps the size the virtualizer already holds, unless that is the browser's
  // placeholder (a turn that never rendered): it is then given the mean of the turns truly
  // measured so far, and its own size once it is promoted. Flow mode measures as ever. The mean
  // is over turns, not over measurements: each mounted wrapper counts once with its latest size
  // (a streaming turn resized hundreds of times would otherwise dominate it), and a wrapper that
  // has unmounted no longer counts.
  // Every flow turn's height as last laid out. Detaching a hidden panel makes the browser forget the
  // sizes it remembers for skipped turns (`content-visibility`), so each would come back at the
  // 600 px placeholder and the kept scroll position would point at another turn.
  const flowSizes = useRef(new Map<string, number>());
  const measuredSizes = useRef(new Map<string, { size: number; node: WeakRef<HTMLElement> }>());
  const meanMeasured = (): number | null => {
    let sum = 0;
    let count = 0;
    for (const [key, entry] of measuredSizes.current) {
      if (entry.node.deref()?.isConnected !== true) {
        measuredSizes.current.delete(key);
        continue;
      }
      sum += entry.size;
      count += 1;
    }
    return count > 0 ? Math.round(sum / count) : null;
  };
  const isPlaceholder = (el: HTMLElement): boolean => {
    const turn = el.querySelector("[data-turn-state]");
    const content = turn?.firstElementChild;
    return (
      turn instanceof HTMLElement &&
      content instanceof HTMLElement &&
      !content.checkVisibility({ contentVisibilityAuto: true }) &&
      Math.round(turn.getBoundingClientRect().height) === PLACEHOLDER_TURN_PX
    );
  };
  const measureTurn = useCallback(
    (
      el: HTMLElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLElement, HTMLElement>,
    ): number => {
      const unpromoted = virtualRef.current && !el.hasAttribute(TURN_MEASURED_ATTR);
      if (unpromoted) {
        const index = Number(el.getAttribute("data-index"));
        if (isPlaceholder(el)) return meanMeasured() ?? ESTIMATED_TURN_PX;
        return instance.measurementsCache[index]?.size ?? ESTIMATED_TURN_PX;
      }
      const box = entry?.borderBoxSize?.[0];
      const size = Math.round(box !== undefined ? box.blockSize : el.getBoundingClientRect().height);
      const key = el.getAttribute("data-turn-key");
      // The observer's own box, so no layout is read; a detached turn reports 0.
      if (key !== null && !virtualRef.current && entry !== undefined && entry.contentRect.height > 0)
        flowSizes.current.set(key, entry.contentRect.height);
      // Guard `isPlaceholder` (forced layout read via `checkVisibility` + `getBoundingClientRect`)
      // behind the exact placeholder height band (600 px + optional 40 px `pb-10` gap) so streaming
      // resizes never trigger a synchronous layout read per frame.
      const mayBePlaceholder = size >= PLACEHOLDER_TURN_PX - 1 && size <= PLACEHOLDER_TURN_PX + 44;
      if (key !== null && (!mayBePlaceholder || !isPlaceholder(el))) {
        measuredSizes.current.set(key, { size, node: new WeakRef(el) });
      }
      return size;
    },
    // `isPlaceholder` and `meanMeasured` close over nothing that changes.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const virtualizer = useVirtualizer({
    measureElement: measureTurn,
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
  useVisibleRangePublisher(threadId, virtual ? virtualizer : null, listRef);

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

  // Tracks viewport-resize transitions (SidePanel/Sidebar width animation, split sash drags,
  // composer height changes) so browser scroll clamps are never misread as a user scroll-up.
  const resizing = useRef(false);
  const followDuringResize = useRef(false);

  // A scroll up that is not a wheel (the scrollbar, keys) escapes `use-stick-to-bottom` only in a
  // timer that skips any scroll made while the content resized, and here the turns scrolled into
  // view are measured (resized) at once, so the follow would pull the reader back down. Nothing
  // else moves this list up while it follows the bottom (adjustments are off then, and a shrink
  // lowers `scrollHeight`), so such a scroll is the reader's own and escapes at once.
  useEffect(() => {
    const el = ctx.scrollRef.current;
    if (el === null) return;
    let lastInput = -Infinity;
    let pointerHeld = false;
    let resizedAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onInput = (): void => {
      lastInput = performance.now();
    };
    // `use-stick-to-bottom` lets go on a wheel up only where `overflow` is one plain word (this list's
    // is "hidden auto"), and reads no scroll while the content grows: a reply streaming in pulled
    // the reader back to the bottom. So the list lets go itself.
    const onWheel = (e: WheelEvent): void => {
      onInput();
      if (e.deltaY < 0 && !e.ctrlKey && Math.abs(e.deltaY) > Math.abs(e.deltaX) && !ctx.state.escapedFromLock && wheelsList(e.target, el)) ctx.stopScroll();
    };
    const onPointerDown = (): void => {
      pointerHeld = true;
      onInput();
    };
    const onPointerUp = (): void => {
      if (pointerHeld) onInput();
      pointerHeld = false;
    };
    // The browser may keep the release of a scrollbar drag to itself: the next move without a
    // button tells it is over.
    const onPointerMove = (e: PointerEvent): void => {
      if (pointerHeld && e.buttons === 0) onPointerUp();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isScrollKey(e)) onInput();
    };
    // The mutation covers what the size does not show: a code block highlighted in place shrinks and
    // grows back inside one frame, and only the clamped scroll is left of it.
    const changed = (): void => {
      resizedAt = performance.now();
    };
    const sizes = new ResizeObserver(changed);
    const contents = new MutationObserver(changed);
    if (listRef.current !== null) {
      sizes.observe(listRef.current);
      contents.observe(listRef.current, { childList: true, subtree: true });
    }
    /** See `LAYOUT_NOISE_MS`. */
    const isLayoutNoise = (): boolean => {
      const now = performance.now();
      if (pointerHeld || revealing.current || now - lastInput <= READER_INPUT_MS) return false;
      if (settleUntil.current > 0) return true;
      const changedNow = el.scrollHeight !== lastHeight || now - resizedAt < LAYOUT_NOISE_MS;
      // A stream changes the content on every frame: there a move of more than a view is a jump.
      const streaming = turnsRef.current.at(-1)?.state === "running";
      return changedNow && (!streaming || lastTop - el.scrollTop <= el.clientHeight);
    };
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    let lastClientWidth = el.clientWidth;
    let lastClientHeight = el.clientHeight;
    const onScroll = (): void => {
      const { scrollTop, scrollHeight, clientWidth, clientHeight } = el;
      const sameViewport = clientWidth === lastClientWidth && clientHeight === lastClientHeight;
      // Not judged by `lastTop`: the library compares with its own last write, which the clamp may
      // have undercut before any event told this handler of it.
      const noise =
        ctx.state.isAtBottom && !ctx.state.escapedFromLock && el.isConnected && clientHeight > 0 && isLayoutNoise();
      if (noise) {
        // `use-stick-to-bottom` reads the same event in a 1 ms timer and would let go: take the
        // follow back right after it.
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!visibleRef.current || revealing.current || !el.isConnected || performance.now() - lastInput < READER_INPUT_MS) return;
          if (ctx.state.isAtBottom && !ctx.state.escapedFromLock) return;
          ctx.state.escapedFromLock = false;
          kept.current = { top: el.scrollTop, escaped: false };
          void ctx.scrollToBottom("instant");
          pin();
        }, ESCAPE_VERDICT_DELAY_MS);
      } else if (
        virtualRef.current &&
        ctx.state.isAtBottom &&
        el.isConnected &&
        sameViewport &&
        !isMutatingLayout() &&
        !resizing.current &&
        scrollTop < lastTop &&
        scrollHeight >= lastHeight
      )
        ctx.stopScroll();
      lastTop = scrollTop;
      lastHeight = scrollHeight;
      lastClientWidth = clientWidth;
      lastClientHeight = clientHeight;
    };
    const jumped = (): void => clearTimeout(timer);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", onInput, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerUp, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("keydown", onKeyDown, { passive: true, capture: true });
    document.addEventListener(READER_JUMP_EVENT, jumped);
    return () => {
      clearTimeout(timer);
      sizes.disconnect();
      contents.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onInput);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      document.removeEventListener(READER_JUMP_EVENT, jumped);
    };
    // `pin` and the refs below are stable for the list's life.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.scrollRef, ctx.state, ctx.stopScroll]);

  // The scroller turns the browser's scroll anchoring off (this list positions itself), but away from
  // the bottom in flow nobody does: a skipped turn above the view that renders for the first time
  // takes its real height and would shift what is being read.
  const anchored = !virtual && !ctx.isAtBottom;
  useLayoutEffect(() => {
    const el = scrollElement();
    if (el === null || !anchored) return;
    el.style.overflowAnchor = "auto";
    return () => {
      el.style.overflowAnchor = "";
    };
  }, [anchored, scrollElement]);

  // The flip guard (see `guardFlipFollow` below): set while it holds the follow.
  const flipGuard = useRef<(() => void) | null>(null);
  // One owner positions the list while the flip guard holds it. `use-stick-to-bottom` writes
  // `scrollTop` on its own (its ResizeObserver clamps to its bottom, `scrollHeight - 1 -
  // clientHeight`, one pixel above ours, and its follow animation), and those writes would
  // alternate with the guard's pin frame by frame (a 1 px jitter at the flip). While the guard is
  // active, the library's writes through its state are dropped; the list's own writes go through
  // `writeScrollTop`, which always reaches the element.
  const writeScrollTop = useLibraryWritesGate(ctx, () => flipGuard.current !== null);

  // Settling (see `SETTLE_MAX_MS`): from the mount, and again from every re-show.
  const settleUntil = useRef(0);
  const settleFrame = useRef<number | null>(null);
  const followingBottom = useCallback(
    (): boolean => visible && ctxRef.current.state.isAtBottom && !ctxRef.current.state.escapedFromLock && !revealing.current,
    [visible],
  );
  const pin = useCallback((): void => {
    const el = scrollElement();
    if (el === null || !el.isConnected || el.clientHeight === 0 || revealing.current) return;
    const bottom = el.scrollHeight - el.clientHeight;
    // Through the library's setter, so its scroll handler does not read this as the reader's own scroll.
    if (el.scrollTop < bottom) writeScrollTop(bottom);
  }, [scrollElement, writeScrollTop]);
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
  // Turns arriving in bulk (the open, a replay chunk) start the settle again.
  const settledCount = useRef(count);
  useLayoutEffect(() => {
    const grew = count - settledCount.current;
    settledCount.current = count;
    if (grew > 1 && followingBottom()) settle();
  }, [count, followingBottom, settle]);
  // Every commit while settling (a measurement re-render moves the bottom): pinned before paint.
  useLayoutEffect(() => {
    if (settleUntil.current > 0 && followingBottom()) pin();
  });

  // The flip from flow to virtual (the 40th turn): the turns mounted in flow were measured at
  // whatever size they had rendered, a never-reached one at its `content-visibility` placeholder,
  // and virtual mode renders them in full, so a reader following the bottom is pinned there
  // at once and for the remeasure burst that follows, never left to the smooth follow.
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
    // Only a mode/count/visibility change can trigger the flow→virtual flip.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [virtual, count, visible]);
  // Re-laying the list out at the flip lowers `scrollHeight` for a moment, and the clamped scroll
  // reads to `use-stick-to-bottom` as the reader scrolling up: it would drop the follow and the
  // stream would grow below the view (measured: 36 px more below the bottom every line). For
  // `SETTLE_MAX_MS`, and after it while a turn streams, the lock is kept and the bottom re-pinned
  // each frame. It lets go the moment anything moves the view up that is not our own pin and not
  // a shrinking list (find-in-page, `scrollIntoView`, a jump to a turn, the scrollbar, the wheel,
  // keys), when the panel is hidden, and when the scroll element is replaced. (`flipGuard`, its
  // handle, is declared above with the write gate it drives.)
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => () => flipGuard.current?.(), []);
  // Set below, once `wakePromotion` exists: a guard that lets go wakes a queue it was holding.
  const wakeRef = useRef<() => void>(() => {});
  function guardFlipFollow(): void {
    flipGuard.current?.();
    const el = scrollElement();
    if (el === null) return;
    const until = performance.now() + SETTLE_MAX_MS;
    let frame = 0;
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    const readerInput = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const onInput = (event: Event): void => stop(event.type);
    const stop = (reason: string): void => {
      cancelAnimationFrame(frame);
      for (const type of readerInput) el.removeEventListener(type, onInput);
      flipGuard.current = null;
      // Why it let go, for the E2E (the same gate as the other diagnostics).
      if (DIAGNOSTICS_ENABLED) listRef.current?.setAttribute("data-flip-guard-release", reason);
      wakeRef.current();
    };
    for (const type of readerInput) el.addEventListener(type, onInput, { passive: true });
    flipGuard.current = () => stop("replaced");
    const tick = (): void => {
      if (!visibleRef.current) return stop("hidden");
      if (!el.isConnected || scrollElement() !== el) return stop("detached");
      // Moved up by more than the list shrank: not ours, not a re-layout. A shrink (the running
      // turn's transient loader row) excuses only its own height, so a programmatic scroll up
      // that lands in such a frame still releases.
      const shrunk = Math.max(0, lastHeight - el.scrollHeight);
      if (el.scrollTop < lastTop - shrunk - GUARD_RELEASE_UP_PX) return stop("scroll-up");
      // Past the settle window the guard lasts while a turn streams: the library does not take
      // the follow back on its own after the flip (measured: it stayed dropped to the end).
      if (performance.now() >= until && turnsRef.current.at(-1)?.state !== "running") return stop("settled");
      ctx.state.escapedFromLock = false;
      pin();
      lastTop = el.scrollTop;
      lastHeight = el.scrollHeight;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    if (DIAGNOSTICS_ENABLED) listRef.current?.removeAttribute("data-flip-guard-release");
  }

  // Promotion of virtual-mode wrappers (see `TURN_MEASURED_ATTR`): one skipped wrapper per frame,
  // nearest the viewport first, so the flip never renders every mounted turn in one frame.
  const promoteQueue = useRef(new Set<HTMLElement>());
  const promoteFrame = useRef<number | null>(null);
  const promote = useCallback(
    (node: HTMLElement): void => {
      node.setAttribute(TURN_MEASURED_ATTR, "");
      virtualizer.measureElement(node);
    },
    [virtualizer],
  );
  const promoteNext = useCallback((): void => {
    promoteFrame.current = null;
    // A hidden panel is detached: its geometry reads zero, which is not "at the bottom". The
    // queue holds and is woken again when the panel is shown (see the re-show handler).
    if (!visibleRef.current) return;
    const el = scrollElement();
    const queue = promoteQueue.current;
    for (const node of queue) if (!node.isConnected) queue.delete(node);
    if (el === null || queue.size === 0) return;
    const view = el.getBoundingClientRect();
    const distanceOf = (node: HTMLElement): number => {
      const r = node.getBoundingClientRect();
      return r.bottom < view.top ? view.top - r.bottom : r.top > view.bottom ? r.top - view.bottom : 0;
    };
    // Every turn in view is promoted at once (it renders now whatever we do, and must be measured).
    let nearest: HTMLElement | null = null;
    let nearestDistance = Infinity;
    for (const node of queue) {
      const distance = distanceOf(node);
      if (distance === 0) {
        queue.delete(node);
        promote(node);
      } else if (distance < nearestDistance) {
        nearest = node;
        nearestDistance = distance;
      }
    }
    // A reader following the bottom is not shifted by turns far above the view growing to their
    // real size, so those wait (a scroll wakes the queue); anyone else gets one per frame. The
    // library's own `isAtBottom` flaps for a few frames after a send (the smooth follow lags the
    // new content), so while the flip guard holds the follow that holds the queue too.
    // The bottom is also judged from the scroll geometry: after a hide and show the library may
    // hold the reader as escaped while they sit at the bottom all the same.
    const nearBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= NEAR_BOTTOM_PX;
    if (flipGuard.current !== null || followingBottom() || nearBottom || nearest === null) return;
    queue.delete(nearest);
    promote(nearest);
    if (queue.size > 0) promoteFrame.current = requestAnimationFrame(promoteNext);
  }, [promote, scrollElement, followingBottom]);
  const wakePromotion = useCallback((): void => {
    if (promoteQueue.current.size > 0 && promoteFrame.current === null)
      promoteFrame.current = requestAnimationFrame(promoteNext);
  }, [promoteNext]);
  wakeRef.current = wakePromotion;
  useEffect(() => {
    const el = scrollElement();
    el?.addEventListener("scroll", wakePromotion, { passive: true });
    // A chain cancelled by the last cleanup (a dependency changed) starts again.
    wakePromotion();
    return () => {
      el?.removeEventListener("scroll", wakePromotion);
      if (promoteFrame.current !== null) cancelAnimationFrame(promoteFrame.current);
      promoteFrame.current = null;
    };
  }, [scrollElement, wakePromotion]);
  /** Promotes `node` now (in view, or already rendered), or queues it for its turn when `staged`. */
  const consider = useCallback(
    (node: HTMLElement, staged: boolean): void => {
      if (node.hasAttribute(TURN_MEASURED_ATTR)) return;
      const content = node.querySelector("[data-turn-state]")?.firstElementChild;
      const el = scrollElement();
      const rendered = content instanceof HTMLElement && content.checkVisibility({ contentVisibilityAuto: true });
      let inView = false;
      if (el !== null) {
        const view = el.getBoundingClientRect();
        const r = node.getBoundingClientRect();
        inView = r.bottom > view.top && r.top < view.bottom;
      }
      if (rendered || inView || !staged) return promote(node);
      promoteQueue.current.add(node);
      if (promoteFrame.current === null) promoteFrame.current = requestAnimationFrame(promoteNext);
    },
    [promote, promoteNext, scrollElement],
  );
  /**
   * The virtual wrapper's ref: measured as ever, then promoted now or in turn. Only the turns
   * kept across the flip, and those the range mounts while it settles, wait; a turn mounted
   * later (an open, a scroll) is measured at once.
   */
  const itemRef = useCallback(
    (node: HTMLElement | null): void => {
      virtualizer.measureElement(node as HTMLElement);
      if (node !== null) consider(node, flipping.current || performance.now() < stageUntil.current);
    },
    [virtualizer, consider],
  );

  const writeRestored = useCallback(
    (top: number): void => {
      // A flip guard still holding the bottom (its "hidden" release waits for a frame the detached
      // panel never got) lets go first: the reader goes back up, and the guard must not re-pin.
      flipGuard.current?.();
      writeScrollTop(top);
    },
    [writeScrollTop],
  );
  const restoreSizes = (): void => {
    const list = listRef.current;
    if (list === null || virtualRef.current) return;
    for (const node of list.querySelectorAll<HTMLElement>("[data-turn-key]")) {
      const size = flowSizes.current.get(node.dataset.turnKey ?? "");
      const turn = node.querySelector<HTMLElement>("[data-turn-state]");
      if (size !== undefined && turn !== null) turn.style.containIntrinsicSize = `auto ${size}px`;
    }
  };
  useReshow(ctx, visible, kept, writeRestored, restoreSizes, (restored) => {
    // Detaching the panel made the virtualizer drop its size observers for the mounted turns,
    // in flow mode as well (it runs in both); the same nodes are still mounted, so they are
    // observed (and measured) again, or their sizes would go stale before the switch.
    const list = listRef.current;
    if (list !== null)
      for (const node of list.querySelectorAll<HTMLElement>(":scope > [data-index]"))
        virtualizer.measureElement(node);
    // Wrappers still waiting for promotion were dropped from the queue while detached: they wait
    // again, in stages like at the flip, not all in one frame.
    if (list !== null && virtualRef.current)
      for (const node of list.querySelectorAll<HTMLElement>(`:scope > [data-index]:not([${TURN_MEASURED_ATTR}])`))
        consider(node, true);
    wakePromotion();
    // A reader following the bottom is put back there before paint, in flow as well: the detach
    // reset the scroll to 0, and `use-stick-to-bottom`'s smooth follow would animate down from the top.
    if (!restored) {
      const el = scrollElement();
      if (el !== null) {
        const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
        ctx.state.escapedFromLock = false;
        writeScrollTop(bottom);
        ctx.state.lastScrollTop = el.scrollTop;
        void ctx.scrollToBottom({ animation: "instant", ignoreEscapes: true });
      } else {
        toBottom(el);
      }
      settle();
    }
  });

  // Preserve scroll position across synchronous dockview DOM reparenting (splits, moves, closing splits).
  useEffect(() => {
    const remeasureAll = (): void => {
      const list = listRef.current;
      if (list === null) return;
      for (const node of list.querySelectorAll<HTMLElement>(":scope > [data-index]"))
        virtualizer.measureElement(node);
    };
    return registerLayoutScrollParticipant({
      beforeMutate: () => {
        const el = scrollElement();
        if (!visible || el === null || !el.isConnected || el.clientHeight === 0) {
          layoutSnapRef.current = null;
          return;
        }
        const cur = ctxRef.current;
        const following =
          !revealing.current && (resizing.current ? followDuringResize.current : cur.state.isAtBottom && !cur.state.escapedFromLock);
        layoutSnapRef.current = { top: el.scrollTop, following };
        kept.current = { top: el.scrollTop, escaped: !following };
      },
      afterMutate: () => {
        const el = scrollElement();
        const snap = layoutSnapRef.current;
        if (snap === null || !visible || el === null || !el.isConnected || el.clientHeight === 0) return;
        const cur = ctxRef.current;
        remeasureAll();
        if (snap.following) {
          const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
          cur.state.escapedFromLock = false;
          writeScrollTop(bottom);
          cur.state.lastScrollTop = el.scrollTop;
          void cur.scrollToBottom({ animation: "instant", ignoreEscapes: true });
          settle();
        } else {
          writeRestored(snap.top);
          cur.state.lastScrollTop = el.scrollTop;
          cur.stopScroll();
        }
      },
    });
  }, [visible, kept, scrollElement, writeScrollTop, writeRestored, settle, virtualizer]);

  // Observe viewport size (`scrollRef`) changes (SidePanel/Sidebar width transitions, split sash
  // drags, composer height changes): `use-stick-to-bottom` only observes `contentRef`, so viewport
  // shrinks/grows would otherwise break bottom-lock or misread browser scroll clamps as scroll-up.
  useEffect(() => {
    const el = scrollElement();
    if (el === null || typeof ResizeObserver !== "function") return;
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (!el.isConnected || el.clientHeight === 0 || !visible) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w === lastW && h === lastH) return;
      const cur = ctxRef.current;
      if (!resizing.current) {
        followDuringResize.current = !revealing.current && cur.state.isAtBottom && !cur.state.escapedFromLock;
      }
      lastW = w;
      lastH = h;
      resizing.current = true;
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        resizing.current = false;
      }, 60);
      if (followDuringResize.current) {
        const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
        cur.state.escapedFromLock = false;
        writeScrollTop(bottom);
        cur.state.lastScrollTop = el.scrollTop;
        if (!cur.state.isAtBottom) void cur.scrollToBottom({ animation: "instant", ignoreEscapes: true });
      } else {
        // Keep `lastScrollTop` synced so browser clamping during resize does not flip stick-to-bottom state.
        cur.state.lastScrollTop = el.scrollTop;
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      clearTimeout(clearTimer);
      resizing.current = false;
    };
  }, [visible, scrollElement, writeScrollTop]);

  // An in-message jump (a footnote link) lets go of the bottom before it scrolls, like a reveal:
  // otherwise the follow's spring, still settling after the last turn, pulls the view back down.
  // One document listener per list, matched by containment (the list element can mount later).
  useEffect(() => {
    const onJump = (event: Event): void => {
      const list = listRef.current;
      if (list === null || !(event.target instanceof Node) || !list.contains(event.target)) return;
      flipGuard.current?.();
      settleUntil.current = 0;
      ctx.stopScroll();
    };
    document.addEventListener(READER_JUMP_EVENT, onJump);
    return () => document.removeEventListener(READER_JUMP_EVENT, onJump);
  }, [ctx]);

  // Reveal requests (phase 10). The turn may not be loaded yet (the requester loads it, see
  // `ensureTurnLoaded`): the effect waits for it, and each request is acted on once (its nonce).
  const reveal = useRevealRequest(threadId);
  const revealedNonce = useRef(0);
  const revealTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The request whose flash is running: cleared if the list unmounts first, so it never replays.
  const flashingNonce = useRef<number | null>(null);
  useEffect(() => {
    if (reveal === null || !visible || revealedNonce.current === reveal.nonce) return;
    const index = turnsRef.current.findIndex((turn) => turn.turnId === reveal.turnId);
    if (index < 0) return;
    revealedNonce.current = reveal.nonce;
    clearTimeout(revealTimer.current);
    // Let go of the bottom first: the follow, the settle and the flip guard would all pull back.
    revealing.current = true;
    flashingNonce.current = reveal.nonce;
    flipGuard.current?.();
    settleUntil.current = 0;
    ctx.stopScroll();
    // A far turn (not among the rendered rows) jumps: a smooth scroll across hundreds of
    // estimated rows outlasts the flash, so the turn would arrive after its flash had ended.
    const near = !virtualRef.current || virtualizer.getVirtualItems().some((item) => item.index === index);
    const behavior = motionAllowed() && near ? "smooth" : "auto";
    if (virtualRef.current) virtualizer.scrollToIndex(index, { align: "center", behavior });
    else
      listRef.current
        ?.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(reveal.turnId)}"]`)
        ?.scrollIntoView({ block: "center", behavior });
    setFlashed(reveal.turnId);
    revealTimer.current = setTimeout(() => {
      revealing.current = false;
      setFlashed(null);
      flashingNonce.current = null;
      clearReveal(threadId, reveal.nonce);
    }, REVEAL_FLASH_MS);
  }, [reveal, visible, count, ctx, threadId, virtualizer]);
  useEffect(
    () => () => {
      clearTimeout(revealTimer.current);
      revealing.current = false;
      if (flashingNonce.current !== null) clearReveal(threadId, flashingNonce.current);
      releaseTurns(threadId);
    },
    [threadId],
  );

  // AFT-586: consecutive "no change" loop runs collapse into one expandable group.
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // In flow the wrappers never depend on a measurement, so a scroll or a resize re-renders none.
  const inFlow = useMemo(
    () =>
      virtual ? null : (
        <>
          {groupLoopTurns(turns).map((item) => {
            if (item.kind === "turn") {
              const { turn, index } = item;
              const labels = turnLabels(turns, index);
              return (
                <div
                  key={turn.turnId}
                  data-turn-key={turn.turnId}
                  data-index={index}
                  ref={virtualizer.measureElement}
                  className={cn("w-full", index < turns.length - 1 && "pb-10")}
                >
                  <LiveTurn threadId={threadId} turn={turn} agentLabel={agentLabel} flashed={flashed === turn.turnId} retryable={isRetryable(turn, index === turns.length - 1)} showAgent={labels.agent} showAccount={labels.account} knownCommands={knownCommands} />
                </div>
              );
            }
            const expanded = expandedGroups.has(item.key);
            const lastIndex = item.turns[item.turns.length - 1]!.index;
            return (
              <div key={item.key} className={cn("w-full", lastIndex < turns.length - 1 && "pb-10")}>
                <button
                  type="button"
                  data-testid="loop-no-change-group"
                  data-count={String(item.turns.length)}
                  aria-expanded={expanded}
                  onClick={() => toggleGroup(item.key)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-s3-fill px-2.5 py-1 text-ui-xs text-text-muted transition-colors hover:bg-s3-fill-2 hover:text-text"
                >
                  {`${item.turns.length} loop runs · no change`}
                </button>
                {expanded ? (
                  <div className="mt-4 flex flex-col gap-10 border-l border-sidebar-line pl-4">
                    {item.turns.map(({ turn, index }) => {
                      const labels = turnLabels(turns, index);
                      return (
                        <div key={turn.turnId} data-turn-key={turn.turnId} data-index={index} ref={virtualizer.measureElement} className="w-full">
                          <LiveTurn threadId={threadId} turn={turn} agentLabel={agentLabel} flashed={flashed === turn.turnId} retryable={isRetryable(turn, index === turns.length - 1)} showAgent={labels.agent} showAccount={labels.account} knownCommands={knownCommands} />
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </>
      ),
    [virtual, turns, threadId, agentLabel, flashed, virtualizer.measureElement, expandedGroups, toggleGroup, knownCommands],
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
            const labels = turnLabels(turns, item.index);
            return (
              <div
                key={item.key}
                data-turn-key={turn.turnId}
                data-index={item.index}
                ref={itemRef}
                role="article"
                aria-setsize={count}
                aria-posinset={item.index + 1}
                // The log itself is not live here, or turns mounted by scrolling up would be read out
                // as new. Only the last turn, where new and streaming text lands, is announced.
                aria-live={item.index === count - 1 ? "polite" : undefined}
                // The list's 40 px gap between turns, inside each measured item.
                className={cn("absolute top-0 left-0 w-full", item.index < count - 1 && "pb-10")}
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <LiveTurn threadId={threadId} turn={turn} agentLabel={agentLabel} flashed={flashed === turn.turnId} retryable={isRetryable(turn, item.index === count - 1)} showAgent={labels.agent} showAccount={labels.account} knownCommands={knownCommands} />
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
  empty = null,
}: {
  threadId: string;
  agentLabel: string;
  visible: boolean;
  /** Shown while the thread has no turn yet (a worktree chat before its first message). */
  empty?: ReactNode;
}) {
  const { view, dropped, partial } = useThread(threadId, visible);
  // While hidden the turns shown stay frozen, so no markdown is rendered into a detached tree.
  // The stream is released after `STREAM_RELEASE_DELAY_MS` hidden; showing the panel resumes
  // it from the last folded seq and catches up. A hidden tab trimmed to its tail (the hidden-tab
  // byte budget) shows the tail, so the full turn list is let go, and paints it at once when
  // shown again while the whole thread is rebuilt behind it; one told to let go of its view
  // unmounts its turns too, and replays them when shown again.
  const shown = useRef(view.turns);
  if (visible || dropped || partial) shown.current = view.turns;
  const turns = shown.current;
  const virtualized = useRef(false);
  if (turns.length >= VIRTUALIZE_MIN_TURNS) virtualized.current = true;
  const ctx = useStickToBottomContext();
  const kept = useKeptScroll(ctx, visible);
  // The place kept for a re-show belongs to turns that are gone: a dropped or trimmed tab comes
  // back at the bottom.
  const cut = dropped || (partial && !visible);
  useLayoutEffect(() => {
    if (!cut) return;
    kept.current = null;
    if (!ctx.state.escapedFromLock) return;
    ctx.state.escapedFromLock = false;
    void ctx.scrollToBottom("instant");
  }, [cut, kept, ctx]);
  const loading = visible && turns.length === 0 && view.lastSeq === 0 && (dropped || empty === null);
  const skeleton = useDelayed(loading, SKELETON_DELAY_MS);
  // The owner sent a message here: back to the bottom and following it, even from far up. A short
  // way is animated; a long one (through history) is a jump, as a bulk arrival is. Only the panel
  // on screen answers: a hidden copy of the same thread keeps its own kept place.
  const slide = useSentSlide(ctx, turns.length + useLeaving(threadId).length, visible);
  useEffect(
    () =>
      onMessageSent(threadId, () => {
        const el = ctx.scrollRef.current;
        if (el === null || !visible) return;
        kept.current = null;
        ctx.state.escapedFromLock = false;
        const far = el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight;
        slide(!far);
        void ctx.scrollToBottom(far || !motionAllowed() ? "instant" : "smooth");
      }),
    [threadId, ctx, kept, visible, slide],
  );
  const hasSlashCommand = useMemo(() => turns.some(turnHasSlashCommand), [turns]);
  const knownCommands = useThreadCommandNames(threadId, visible && hasSlashCommand);
  const props: ListProps = {
    threadId,
    agentLabel,
    turns,
    virtual: virtualized.current,
    visible,
    ctx,
    kept,
    knownCommands,
  };
  return (
    <>
      {turns.length === 0 && view.lastSeq === 0 && !dropped ? empty : null}
      {skeleton ? <TurnsSkeleton /> : null}
      <Turns {...props} />
      <LeavingMessages threadId={threadId} turns={turns} />
      <ThreadCloudCard threadId={threadId} turns={turns} />
    </>
  );
}
