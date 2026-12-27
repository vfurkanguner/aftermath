import { type RefObject, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useThreadSnapshot } from "@/data/use-thread";
import { type FindHit, findInTurns } from "./find";
import { announceReaderJump, requestReveal } from "./reveal";

const HIGHLIGHT = "thread-find";
const CURRENT = "thread-find-current";
/** Text on show in a turn that no match may sit in: what a turn's own controls and steps say. */
const SKIP = 'button, svg, [aria-hidden="true"], .sr-only, [data-testid="turn-steps"], [data-testid="turn-steps-card"], [data-testid="message-actions"]';
const WORDS = '[data-testid="message-user-text"], [data-testid="message-assistant"]';

/** The places `query` stands in the words `turn` draws. A match may run over bold or a link. */
const rangesIn = (turn: Element, query: string): Range[] => {
  const ranges: Range[] = [];
  for (const root of turn.querySelectorAll(WORDS)) {
    const nodes: { node: Text; from: number }[] = [];
    let text = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.parentElement?.closest(SKIP) != null) continue;
      nodes.push({ node, from: text.length });
      text += node.data.toLowerCase();
    }
    for (let i = text.indexOf(query); i !== -1; i = text.indexOf(query, i + query.length)) {
      const place = (at: number): [Text, number] => {
        const n = nodes.findLast((x) => x.from <= at)!;
        return [n.node, at - n.from];
      };
      const range = document.createRange();
      range.setStart(...place(i));
      const [end, offset] = place(i + query.length - 1);
      range.setEnd(end, offset + 1);
      ranges.push(range);
    }
  }
  return ranges;
};

/** Marks every match the page holds, and the current one apart; clears both when it ends. */
const useMarks = (log: RefObject<HTMLDivElement | null>, query: string, current: FindHit | undefined): void => {
  useEffect(() => {
    const root = log.current;
    if (root === null || query === "") return;
    let frame = 0;
    let shown = false;
    const draw = (): void => {
      frame = 0;
      const [all, now] = [new Highlight(), new Highlight()];
      for (const turn of root.querySelectorAll<HTMLElement>("[data-turn-key]")) {
        const ranges = rangesIn(turn, query);
        const at = turn.dataset["turnKey"] === current?.turnId ? Math.min(current?.nth ?? 0, ranges.length - 1) : -1;
        ranges.forEach((r, i) => (i === at ? now : all).add(r));
        // A long turn: its match may be off the screen though the turn is not.
        if (at >= 0 && !shown) {
          shown = true;
          const [box, r] = [root.getBoundingClientRect(), ranges[at]!.getBoundingClientRect()];
          if (r.top < box.top + 60 || r.bottom > box.bottom) {
            const match = ranges[at]!.startContainer.parentElement;
            // The reader's own jump: the list lets go of the bottom instead of pulling back to it.
            if (match !== null) announceReaderJump(match);
            match?.scrollIntoView({ block: "center" });
          }
        }
      }
      CSS.highlights.set(HIGHLIGHT, all);
      CSS.highlights.set(CURRENT, now);
    };
    const later = (): void => {
      if (frame === 0) frame = requestAnimationFrame(draw);
    };
    later();
    // Turns come and go as the list scrolls, and a reply may still be growing.
    const seen = new MutationObserver(later);
    seen.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame);
      CSS.highlights.delete(HIGHLIGHT);
      CSS.highlights.delete(CURRENT);
    };
  }, [log, query, current?.turnId, current?.nth]);
};

/** ⌘F in a thread: the words, where they stand, and the way from one to the next. */
export function ThreadFind({ threadId, log, asked, onClose }: { threadId: string; log: RefObject<HTMLDivElement | null>; asked: number; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const query = text.trim().toLowerCase();
  const { turns } = useThreadSnapshot(threadId);
  const settled = useDeferredValue(turns);
  const hits = useMemo(() => findInTurns(settled, query), [settled, query]);
  const index = Math.min(at, hits.length - 1);
  useMarks(log, query, hits[index]);
  // ⌘F again: back to the words, all of them picked.
  useEffect(() => input.current?.select(), [asked]);
  const go = (list: readonly FindHit[], to: number): void => {
    const next = list.length === 0 ? 0 : (to + list.length) % list.length;
    setAt(next);
    const [hit, before] = [list[next], list[index]];
    if (hit !== undefined && (list !== hits || hit.turnId !== before?.turnId)) requestReveal(threadId, hit.turnId);
  };
  const step = (icon: "chevronUp" | "chevronDown", label: string, by: number) => (
    <Button type="button" variant="ghost" size="icon-sm" aria-label={label} title={label} disabled={hits.length === 0} className="size-7 text-text-muted" onClick={() => go(hits, index + by)}>
      <Icon name={icon} size="sm" aria-hidden />
    </Button>
  );
  return (
    <div
      role="search"
      data-testid="thread-find"
      className="absolute top-3 right-4 z-20 flex h-10 w-80 max-w-9/10 items-center gap-0.5 rounded-card border border-control-ring bg-surface pr-1.5 pl-3 shadow-menu"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "Enter" && e.target === input.current) {
          e.preventDefault();
          go(hits, index + (e.shiftKey ? -1 : 1));
        }
      }}
    >
      <Icon name="search" size="sm" className="text-text-muted" aria-hidden />
      <input
        ref={input}
        data-testid="thread-find-input"
        aria-label="Find in this thread"
        placeholder="Find in this thread"
        autoComplete="off"
        spellCheck={false}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const next = findInTurns(turns, e.target.value);
          setAt(0);
          if (next[0] !== undefined) requestReveal(threadId, next[0].turnId);
        }}
        className="ml-2 h-full min-w-0 flex-1 bg-transparent text-ui-base text-text outline-none placeholder:text-text-muted"
      />
      <span data-testid="thread-find-count" role="status" className="mr-1.5 text-ui-sm text-text-muted tabular-nums">
        {query === "" ? "" : hits.length === 0 ? "No matches" : `${index + 1} of ${hits.length}`}
      </span>
      {step("chevronUp", "Previous", -1)}
      {step("chevronDown", "Next", 1)}
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" title="Close" className="size-7 text-text-muted" onClick={onClose}>
        <Icon name="close" size="sm" aria-hidden />
      </Button>
    </div>
  );
}
