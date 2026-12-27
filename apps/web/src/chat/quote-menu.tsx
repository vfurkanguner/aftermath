import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SwapIcon } from "@/components/ui/swap-icon";
import { focusComposerIn } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { riseIn } from "@/motion/small-motion";
import { setQuote } from "./quote";
import { announceCopy } from "./turn-chrome";

/** What holds a thread and its composer: a dock panel, or the side panel's thread. */
const PANEL = '[data-testid="chat-panel"], [data-testid="side-thread"]';

/** Words picked in a reply offer two things right above them: reply to them, or copy them. */
export function QuoteMenu({ threadId, log }: { threadId: string; log: RefObject<HTMLDivElement | null> }) {
  const [at, setAt] = useState<{ x: number; y: number; below: boolean; text: string } | null>(null);
  useEffect(() => {
    const root = log.current;
    if (root === null) return;
    let pressed = false;
    const read = (): void => {
      const s = window.getSelection();
      const text = s?.toString().trim() ?? "";
      if (pressed || s === null || s.isCollapsed || s.rangeCount === 0 || text === "") return setAt(null);
      const range = s.getRangeAt(0);
      const inReply = (n: Node): boolean => {
        const reply = (n instanceof Element ? n : n.parentElement)?.closest('[data-testid="message-assistant"]');
        return reply != null && root.contains(reply);
      };
      if (!inReply(range.startContainer) || !inReply(range.endContainer)) return setAt(null);
      const [box, words] = [root.getBoundingClientRect(), range.getBoundingClientRect()];
      if (words.bottom < box.top || words.top > box.bottom) return setAt(null);
      const below = words.top - box.top < 52;
      const x = Math.min(box.width - 100, Math.max(100, words.left + words.width / 2 - box.left));
      setAt({ x, y: below ? words.bottom - box.top + 8 : words.top - box.top - 8, below, text });
    };
    const down = (e: PointerEvent): void => {
      if (e.target instanceof Element && e.target.closest('[data-testid="quote-menu"]') !== null) return;
      pressed = true;
      setAt(null);
    };
    const up = (): void => {
      if (!pressed) return;
      pressed = false;
      // The click that ends a selection may also clear one: read it after it settled.
      requestAnimationFrame(read);
    };
    document.addEventListener("selectionchange", read);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    root.addEventListener("scroll", read, true);
    return () => {
      document.removeEventListener("selectionchange", read);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      root.removeEventListener("scroll", read, true);
    };
  }, [log]);
  if (at === null) return null;
  return (
    <div className="absolute z-20 -translate-x-1/2 data-[below=false]:-translate-y-full" data-below={at.below} style={{ left: at.x, top: at.y }}>
      <Menu
        text={at.text}
        below={at.below}
        onReply={() => {
          setQuote(threadId, at.text);
          clearSelection();
          const panel = log.current?.closest<HTMLElement>(PANEL);
          if (panel != null && !focusComposerIn(panel)) panel.querySelector<HTMLElement>('[data-testid="side-thread-input"]')?.focus();
        }}
      />
    </div>
  );
}

const clearSelection = (): void => window.getSelection()?.removeAllRanges();

/** How long "Copied" stays before the menu goes with the selection. */
const COPIED_MS = 900;
const COPY_WORDS = { idle: "Copy", copied: "Copied", failed: "Could not copy" } as const;

/** Reply leads: it goes on in the conversation. Copy is a small tool beside it. */
function Menu({ text, below, onReply }: { text: string; below: boolean; onReply: () => void }) {
  const [copy, setCopy] = useState<keyof typeof COPY_WORDS>("idle");
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => riseIn(box.current), []);
  // Other words picked meanwhile were not copied.
  useEffect(() => setCopy("idle"), [text]);
  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => (copy === "copied" ? clearSelection() : setCopy("idle")), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copy]);
  const settle = (next: "copied" | "failed"): void => {
    setCopy(next);
    announceCopy(COPY_WORDS[next]);
  };
  return (
    <div ref={box} role="toolbar" aria-label="Selected words" data-testid="quote-menu" className="flex items-center gap-1 rounded-xl border border-control-ring bg-surface p-1 shadow-menu">
      <Button type="button" variant="primary" size="row" className="h-8 rounded-lg pr-3 text-ui-base has-[>svg]:pl-2.5" data-testid="quote-reply" onClick={onReply}>
        <Icon name="reply" size="sm" aria-hidden />
        Reply
      </Button>
      <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-sidebar-line" />
      <span className="group/copy relative flex">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="rounded-lg"
          data-testid="quote-copy"
          data-result={copy}
          aria-label={COPY_WORDS[copy]}
          onClick={() => {
            // A missing clipboard throws instead of rejecting: both end as "Could not copy".
            Promise.resolve()
              .then(() => navigator.clipboard.writeText(text))
              .then(
                () => settle("copied"),
                () => settle("failed"),
              );
          }}
        >
          <SwapIcon name={copy === "copied" ? "check" : copy === "failed" ? "close" : "copy"} size="sm" aria-hidden className={copy === "copied" ? "text-ok" : copy === "failed" ? "text-danger" : undefined} />
        </Button>
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute left-1/2 -translate-x-1/2 rounded-md bg-surface px-2 py-1 text-ui-sm whitespace-nowrap shadow-hairline transition-opacity duration-(--motion-fast)",
            below ? "top-full mt-2.5" : "bottom-full mb-2.5",
            copy === "idle" ? "text-text opacity-0 group-hover/copy:opacity-100" : copy === "copied" ? "text-ok" : "text-danger",
          )}
        >
          {COPY_WORDS[copy]}
        </span>
      </span>
    </div>
  );
}

/** The quote above the composer's input, with its way out. */
export function QuoteRow({ threadId, quote }: { threadId: string; quote: string }) {
  return (
    <div data-testid="composer-quote" className="flex h-10 w-full items-center gap-2.5 pr-1.5 pl-4 text-ui-base text-text-muted">
      <Icon name="reply" size="sm" aria-hidden />
      <span className="min-w-0 flex-1 truncate" title={quote}>
        {quote}
      </span>
      <Button type="button" variant="ghost" size="icon-sm" data-testid="composer-quote-remove" aria-label="Remove" title="Remove" onClick={() => setQuote(threadId, null)}>
        <Icon name="close" size="sm" aria-hidden />
      </Button>
    </div>
  );
}
