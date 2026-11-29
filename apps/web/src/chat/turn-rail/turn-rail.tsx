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
 * skin provider, knobs, fisheye CSS and chat-message dependency are not used.
 */
import { type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { toggleBookmark, useThreadBookmarks } from "@/data/bookmarks";
import type { TurnView } from "@/data/thread-view";
import { useThread } from "@/data/use-thread";
import { requestReveal } from "../reveal";
import { getActiveTurn, subscribeActiveTurn } from "./active-turn";
import { TURN_RAIL_MIN_TURNS } from "./constants";
import { countSubscription, recordMountMs } from "./diagnostics";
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
  const ticks = useMemo(
    () =>
      items.map((item) => (
        <RailTick
          key={item.turnId}
          turnId={item.turnId}
          index={item.index}
          label={item.label}
          bookmarked={marks.has(item.turnId)}
        />
      )),
    [items, marks],
  );

  const tickAt = useCallback((index: number): HTMLElement | null => {
    const el = navRef.current?.children[index];
    return el instanceof HTMLElement && el.dataset.index === String(index) ? el : null;
  }, []);

  const moveTabStop = useCallback((el: HTMLElement | null): void => {
    if (el === tabStop.current) return;
    if (tabStop.current !== null) tabStop.current.tabIndex = -1;
    if (el !== null) el.tabIndex = 0;
    tabStop.current = el;
  }, []);

  /** Keeps `el` inside the rail's own scroll box when the rail overflows (never scrolls ancestors). */
  const keepInView = useCallback((el: HTMLElement): void => {
    const nav = navRef.current;
    if (nav === null || nav.scrollHeight <= nav.clientHeight) return;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top < nav.scrollTop) nav.scrollTop = top;
    else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
  }, []);

  /** Flips `data-active` / `aria-current` from the old active tick to the new one. */
  const applyActive = useCallback(
    (index: number): void => {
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
      if (nav !== null && !nav.contains(document.activeElement))
        moveTabStop(el ?? tickAt(turnsRef.current.length - 1));
      if (el !== null && previous !== el) keepInView(el);
    },
    [tickAt, moveTabStop, keepInView],
  );

  // One active-turn subscription per rail.
  useLayoutEffect(() => {
    recordMountMs(performance.now() - renderStart.current);
    countSubscription(1);
    const unsubscribe = subscribeActiveTurn(threadId, applyActive);
    return () => {
      unsubscribe();
      countSubscription(-1);
    };
  }, [threadId, applyActive]);

  // A new tick may be the active one, or the tab stop's place.
  useLayoutEffect(() => {
    if (activeEl.current !== null && !activeEl.current.isConnected) activeEl.current = null;
    if (tabStop.current !== null && !tabStop.current.isConnected) tabStop.current = null;
    applyActive(getActiveTurn(threadId));
  }, [items, threadId, applyActive]);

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
    tickAt(target)?.focus();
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
    >
      {ticks}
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
