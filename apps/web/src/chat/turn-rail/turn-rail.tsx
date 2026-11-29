/*
 * Adapted from control-ui's Thread Rail (https://control-ui.dev/r/thread-rail.json), MIT License:
 *
 *   Copyright (c) 2026 Damien Schneider
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 *   and associated documentation files (the "Software"), to deal in the Software without
 *   restriction, including without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all copies or
 *   substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 *   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 *   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 *   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 *
 * Kept from it: a `nav` of one button per turn driven by our data, a roving tab stop with
 * ↑/↓/Home/End (`rovingTarget`), the line as a plain button whose click is ours (it never scrolls
 * anything itself), and one preview card per rail rather than per line. Changed for Aftermath:
 * the upstream rail re-renders every line on hover and holds a popover layer per line; here the
 * active line and the tab stop are flipped on two elements by ref from one active-turn
 * subscription, ticks are memoised and never re-render on scroll or hover, events are delegated,
 * and the preview is AI Elements' InlineCitation over our hover card (`preview-card.tsx`). Its
 * skin provider, knobs, fisheye CSS and chat-message dependency are not used. Since P10-R23 only
 * the ticks near the rail's view (and the tab stop, focused and previewed ticks) are mounted.
 */
import { flushSync } from "react-dom";
import { type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type UIEvent, useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { toggleBookmark, useThreadBookmarks } from "@/data/bookmarks";
import type { TurnView } from "@/data/thread-view";
import { useThread } from "@/data/use-thread";
import { requestReveal } from "../reveal";
import { getActiveTurn, subscribeActiveTurn } from "./active-turn";
import { TURN_RAIL_HIT_PX, TURN_RAIL_MIN_TURNS, TURN_RAIL_OVERSCAN, TURN_RAIL_PITCH_PX } from "./constants";
import { countObserver, countSubscription, recordMountMs } from "./diagnostics";
import { PreviewCard, type PreviewHandle } from "./preview-card";
import { promptWords } from "./preview-text";
import { RailTick } from "./rail-tick";
import "./turn-rail.css";

const TICK_SELECTOR = '[data-testid="turn-rail-tick"]';
const PREVIEW_SELECTOR = '[data-testid="turn-rail-preview"]';

/** The roving focus target for a key, or undefined (from control-ui's Thread Rail). */
function rovingTarget(key: string, index: number, count: number): number | undefined {
  const last = count - 1;
  const targets: Record<string, number> = {
    ArrowDown: Math.min(index + 1, last),
    ArrowUp: Math.max(index - 1, 0),
    Home: 0,
    End: last,
  };
  return targets[key];
}

const tickOf = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>(TICK_SELECTOR) : null;

const indexOf = (tick: HTMLElement): number => Number(tick.dataset.index ?? -1);

const CONVERSATION_STOP_LABEL = "Conversation";
/** Marks the conversation scroller the rail made a tab stop (its focus ring is in turn-rail.css). */
const RAIL_STOP_ATTR = "data-rail-stop";

type Range = { start: number; end: number };

/**
 * The ticks inside the rail's scroll box, plus `TURN_RAIL_OVERSCAN` on each side (P10-R23). Tick
 * `i`'s box starts at `i × pitch` in the rail's padding box, so the box's scroll offset maps to
 * indices without measuring a tick.
 */
function rangeOf(scrollTop: number, height: number, count: number): Range {
  if (count === 0) return { start: 0, end: -1 };
  const first = Math.floor(scrollTop / TURN_RAIL_PITCH_PX) - TURN_RAIL_OVERSCAN;
  const last = Math.ceil((scrollTop + height) / TURN_RAIL_PITCH_PX) + TURN_RAIL_OVERSCAN;
  return { start: Math.max(0, first), end: Math.min(count - 1, last) };
}

/**
 * Rows of the very first window, before the rail is measured: about one tall rail's worth. The
 * first layout effect scrolls the rail and measures it before the first paint, so this only
 * sizes the first render; the window on screen is exact from the first frame.
 */
const FIRST_WINDOW_GUESS = 64;

/**
 * The conversation's turn rail: one tick per turn in the left gutter, the active turn longer and
 * brighter, a hover preview and bookmarks. Mounted inside `Conversation`, absolutely positioned,
 * so the message column never moves. Nothing while the panel is hidden: its lease on the thread is
 * then let go, so a hidden tab's view is held (and counted against the hidden-tab budget) once,
 * by its turn list.
 */
export function TurnRail({ threadId, visible }: { threadId: string; visible: boolean }) {
  if (!visible) return null;
  return <RailBody threadId={threadId} />;
}

function RailBody({ threadId }: { threadId: string }) {
  // The same held view as the turn list's (one entry per thread, shared): no second replay.
  const { view } = useThread(threadId, true);
  if (view.turns.length < TURN_RAIL_MIN_TURNS) return null;
  return <RailNav key={threadId} threadId={threadId} turns={view.turns} />;
}

function RailNav({ threadId, turns }: { threadId: string; turns: TurnView[] }) {
  const renderStart = useRef(performance.now());
  const ctx = useStickToBottomContext();
  const marks = useThreadBookmarks(threadId);
  const navRef = useRef<HTMLElement>(null);
  const previewRef = useRef<PreviewHandle>(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const activeEl = useRef<HTMLElement | null>(null);
  const tabStop = useRef<HTMLElement | null>(null);
  const hovered = useRef<HTMLElement | null>(null);

  // Turns are only ever appended and a turn's prompt never changes: the count and the last id
  // identify the tick list, so a streaming delta rebuilds nothing.
  const lastId = turns.at(-1)?.turnId ?? "";
  const items = useMemo(
    () => turnsRef.current.map((turn, index) => ({ turnId: turn.turnId, index, label: promptWords(turn.userText) })),
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [turns.length, lastId],
  );
  // P10-R23: only the ticks the rail shows are in the DOM (phase 4b's openDomNodes budget), plus
  // the tab stop (focus is never lost when its tick scrolls off), the focused tick and the tick
  // whose preview is open. A track as tall as every tick keeps the scroll height and each tick's
  // place (`top = index × pitch`) exactly as with every tick mounted.
  const [range, setRange] = useState<Range>(() => {
    // Around where the rail will be scrolled: the active turn, or the end (a thread opens there).
    const active = getActiveTurn(threadId);
    const at = active >= 0 && active < turns.length ? active : turns.length - 1;
    return { start: Math.max(0, at - FIRST_WINDOW_GUESS - TURN_RAIL_OVERSCAN), end: Math.min(turns.length - 1, at + TURN_RAIL_OVERSCAN) };
  });
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const tabIndexAt = useRef(-1);
  const pendingFocus = useRef(-1);
  const count = items.length;

  /**
   * Sets the window from the rail's scroll position, synchronously: from a scroll event, a resize
   * or a `keepInView`, the new window commits before the next paint, so the ticks on screen are
   * never missing for a frame (an unchanged range sets nothing). Inside a layout effect the update
   * is already synchronous.
   */
  const measure = useCallback((): void => {
    const nav = navRef.current;
    if (nav === null) return;
    const next = rangeOf(nav.scrollTop, nav.clientHeight, turnsRef.current.length);
    flushSync(() => setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next)));
  }, []);

  /** Keeps tick `index` inside the rail's own scroll box when the rail overflows (never scrolls ancestors). */
  const keepInView = useCallback(
    (index: number): void => {
      const nav = navRef.current;
      if (nav === null || nav.scrollHeight <= nav.clientHeight) return;
      const top = index * TURN_RAIL_PITCH_PX;
      const bottom = top + TURN_RAIL_HIT_PX;
      if (top < nav.scrollTop) nav.scrollTop = top;
      else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
      else return;
      // The tick it scrolled to is mounted now, not when the scroll event comes.
      measure();
    },
    [measure],
  );

  const onScroll = (_event: UIEvent<HTMLElement>): void => measure();
  useLayoutEffect(() => {
    // Once, before the first paint: the rail scrolled to where it will be (the active turn, else
    // the end), then measured, so the first frame already shows that window.
    const active = getActiveTurn(threadId);
    keepInView(active >= 0 ? active : turnsRef.current.length - 1);
    measure();
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    measure();
    const nav = navRef.current;
    if (nav === null) return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    countObserver(1);
    return () => {
      observer.disconnect();
      countObserver(-1);
    };
  }, [measure, count]);

  const mountedIndices = (): number[] => {
    const extra = [tabIndexAt.current, pendingFocus.current, hovered.current === null ? -1 : indexOf(hovered.current)];
    const out: number[] = [];
    for (let i = range.start; i <= Math.min(range.end, count - 1); i++) out.push(i);
    for (const i of extra) if (i >= 0 && i < count && (i < range.start || i > range.end) && !out.includes(i)) out.push(i);
    // Index order is DOM order: a later tick paints over the one before (P10-R20) and Tab follows it.
    return out.sort((a, b) => a - b);
  };
  const indices = mountedIndices();
  const renderedKey = indices.length === 0 ? "" : `${indices[0]}-${indices.at(-1)}-${indices.length}`;

  const tickAt = useCallback((index: number): HTMLElement | null => {
    const el = navRef.current?.querySelector<HTMLElement>(`${TICK_SELECTOR}[data-index="${index}"]`);
    return el ?? null;
  }, []);

  const moveTabStop = useCallback((el: HTMLElement | null, index: number = el === null ? -1 : indexOf(el)): void => {
    if (el !== tabStop.current) {
      if (tabStop.current !== null) tabStop.current.tabIndex = -1;
      if (el !== null) el.tabIndex = 0;
      tabStop.current = el;
    }
    if (tabIndexAt.current !== index) {
      tabIndexAt.current = index;
      // An unmounted tab stop must be mounted (it is the rail's only way in by keyboard).
      if (el === null && index >= 0) rerender();
    }
  }, []);


  const activeIndex = useRef(-1);
  const mountRecorded = useRef(false);
  /** Flips `data-active` / `aria-current` from the old active tick to the new one. */
  const applyActive = useCallback(
    (index: number): void => {
      const moved = activeIndex.current !== index;
      activeIndex.current = index;
      const el = index >= 0 ? tickAt(index) : null;
      const previous = activeEl.current;
      if (previous !== el) {
        if (previous !== null) {
          previous.removeAttribute("data-active");
          previous.removeAttribute("aria-current");
        }
        if (el !== null) {
          el.setAttribute("data-active", "true");
          el.setAttribute("aria-current", "location");
        }
        activeEl.current = el;
      }
      const nav = navRef.current;
      // The one tab stop follows the active turn unless the owner is moving through the rail.
      if (nav !== null && !nav.contains(document.activeElement)) {
        const stop = index >= 0 ? index : turnsRef.current.length - 1;
        moveTabStop(tickAt(stop), stop);
      }
      // A new active turn is scrolled into the rail's view, which also mounts its tick (the range
      // follows the scroll). Only on a change: the owner may scroll the rail away from it.
      if (index >= 0 && moved) keepInView(index);
    },
    [tickAt, moveTabStop, keepInView],
  );

  // Review I2 (m10's mirror): Tab out of the rail must not jump into the turn list's overscan above
  // the view, where focusing a control scrolls the conversation away. While the rail is mounted the
  // conversation's scroller is the next tab stop (a named, focusable group; focusing a scroll box
  // does not scroll it, and the arrow keys then scroll the conversation); Shift+Tab from it is
  // back on the rail.
  useLayoutEffect(() => {
    const el = ctx.scrollRef.current;
    if (!(el instanceof HTMLElement) || el.hasAttribute("tabindex")) return;
    el.tabIndex = 0;
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", CONVERSATION_STOP_LABEL);
    el.setAttribute(RAIL_STOP_ATTR, "");
    return () => {
      el.removeAttribute("tabindex");
      el.removeAttribute("role");
      el.removeAttribute("aria-label");
      el.removeAttribute(RAIL_STOP_ATTR);
    };
  }, [ctx.scrollRef]);

  // One active-turn subscription per rail.
  useLayoutEffect(() => {
    countSubscription(1);
    const unsubscribe = subscribeActiveTurn(threadId, applyActive);
    return () => {
      unsubscribe();
      countSubscription(-1);
    };
  }, [threadId, applyActive]);

  // A newly mounted tick may be the active one, the tab stop or the one waiting for focus.
  useLayoutEffect(() => {
    if (activeEl.current !== null && !activeEl.current.isConnected) activeEl.current = null;
    if (tabStop.current !== null && !tabStop.current.isConnected) tabStop.current = null;
    if (tabStop.current === null && tabIndexAt.current >= 0) moveTabStop(tickAt(tabIndexAt.current), tabIndexAt.current);
    applyActive(getActiveTurn(threadId));
    if (pendingFocus.current >= 0) {
      const el = tickAt(pendingFocus.current);
      if (el !== null) {
        pendingFocus.current = -1;
        el.focus();
      }
    }
    // TURN_RAIL_MOUNT_MS: first render → the commit in which the window matches the rail's real
    // scroll position, so every render the open costs is in it.
    const nav = navRef.current;
    if (!mountRecorded.current && nav !== null) {
      const want = rangeOf(nav.scrollTop, nav.clientHeight, count);
      if (want.start === range.start && want.end === range.end) {
        mountRecorded.current = true;
        recordMountMs(performance.now() - renderStart.current);
      }
    }
  }, [items, renderedKey, range, count, threadId, applyActive, moveTabStop, tickAt]);

  /** Focuses tick `index`, mounting it first when it is outside the rail's view. */
  const focusTick = (index: number): void => {
    keepInView(index);
    const el = tickAt(index);
    if (el !== null) {
      el.focus();
      return;
    }
    pendingFocus.current = index;
    rerender();
  };

  const turnAt = useCallback((index: number): TurnView | undefined => turnsRef.current[index], []);
  // `undefined` until the conversation's scroller attaches.
  const scroller = useCallback((): HTMLElement | null => ctx.scrollRef.current ?? null, [ctx.scrollRef]);
  const onPreviewClosed = useCallback((): void => {
    hovered.current = null;
  }, []);

  /** Closes the card and re-arms the hover, so the same tick opens it again. */
  const closePreview = (): void => {
    hovered.current = null;
    previewRef.current?.close();
  };
  const onPointerOver = (event: PointerEvent<HTMLElement>): void => {
    const tick = tickOf(event.target);
    if (tick === null) return;
    if (tick === hovered.current) {
      // Back on the tick that owns the card (the portaled card is inside the nav in React's tree,
      // so leaving the tick for the card fired no nav leave): cancel the card's pending close.
      // Moves between the tick's own children are ignored.
      const from = event.relatedTarget;
      if (from instanceof Node && tick.contains(from)) return;
    }
    hovered.current = tick;
    previewRef.current?.show(indexOf(tick), tick);
  };
  const onPointerLeave = (): void => {
    hovered.current = null;
    previewRef.current?.hide();
  };
  const onFocus = (event: FocusEvent<HTMLElement>): void => {
    const tick = tickOf(event.target);
    if (tick === null) return;
    moveTabStop(tick);
    previewRef.current?.show(indexOf(tick), tick);
  };
  const onBlur = (event: FocusEvent<HTMLElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && navRef.current?.contains(next)) return;
    if (next instanceof Element && next.closest(PREVIEW_SELECTOR) !== null) return;
    previewRef.current?.hide();
  };
  const onClick = (event: MouseEvent<HTMLElement>): void => {
    const tick = tickOf(event.target);
    const turnId = tick?.dataset.turnId;
    if (turnId === undefined) return;
    closePreview();
    requestReveal(threadId, turnId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      closePreview();
      return;
    }
    const tick = tickOf(event.target);
    if (tick === null) return;
    if ((event.key === "b" || event.key === "B") && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      // Auto-repeat would toggle twice or more: one toggle per press.
      if (event.repeat) return;
      const turnId = tick.dataset.turnId;
      if (turnId !== undefined) toggleBookmark(threadId, turnId);
      return;
    }
    const target = rovingTarget(event.key, indexOf(tick), turnsRef.current.length);
    if (target === undefined) return;
    event.preventDefault();
    focusTick(target);
  };

  return (
    <nav
      ref={navRef}
      data-testid="turn-rail"
      aria-label="Turns"
      className="turn-rail"
      onPointerOver={onPointerOver}
      onPointerLeave={onPointerLeave}
      onFocus={onFocus}
      onBlur={onBlur}
      onClick={onClick}
      onKeyDown={onKeyDown}
      // The owner scrolling the rail closes the card; `keepInView` scrolling it does not.
      onWheel={closePreview}
      onTouchMove={closePreview}
      onScroll={onScroll}
      data-turn-count={count}
      // Review M3: only the ticks near the view are mounted (P10-R23); the description gives a
      // screen reader the total and the way through it. The nav's name stays "Turns".
      aria-description={`${count} turns. Use the arrow keys, Home and End to move between them.`}
    >
      <div aria-hidden="true" className="turn-rail-track" style={{ height: count * TURN_RAIL_PITCH_PX }} />
      {indices.map((i) => {
        const item = items[i]!;
        return <RailTick key={item.turnId} turnId={item.turnId} index={i} label={item.label} bookmarked={marks.has(item.turnId)} />;
      })}
      <PreviewCard
        ref={previewRef}
        threadId={threadId}
        turnAt={turnAt}
        scroller={scroller}
        onClosed={onPreviewClosed}
      />
    </nav>
  );
}
