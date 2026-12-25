import { type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { focusComposerIn } from "@/dock/dock-store";
import { setQuote } from "./quote";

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
  const done = (): void => window.getSelection()?.removeAllRanges();
  return (
    <div
      role="toolbar"
      aria-label="Selected words"
      data-testid="quote-menu"
      className="absolute z-20 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-control-ring bg-surface p-1 shadow-menu data-[below=false]:-translate-y-full"
      data-below={at.below}
      style={{ left: at.x, top: at.y }}
    >
      <Button
        type="button"
        variant="chip"
        size="row"
        data-testid="quote-reply"
        onClick={() => {
          setQuote(threadId, at.text);
          done();
          const panel = log.current?.closest<HTMLElement>(PANEL);
          if (panel != null && !focusComposerIn(panel)) panel.querySelector<HTMLElement>('[data-testid="side-thread-input"]')?.focus();
        }}
      >
        <Icon name="reply" size="sm" aria-hidden />
        Reply to this
      </Button>
      <Button
        type="button"
        variant="quiet"
        size="row"
        data-testid="quote-copy"
        onClick={() => {
          void navigator.clipboard.writeText(at.text);
          done();
        }}
      >
        Copy
      </Button>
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
