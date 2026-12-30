import "./page-card.css";
import { type Hue, HUE_SOLID, hueOf } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { bridge, showPage } from "@/side/browser/browser-store";
import type { TurnPage } from "./page-of-turn";

/*
 * The page the agent opened, as a card in its reply: a small drawn page with the site's letter, its
 * title and its address. A click shows the page beside the chat. One card a turn: it follows the
 * agent from page to page, and says what the agent does there while it works.
 */

const letterOf = (page: TurnPage): string => (/[\p{L}\p{N}]/u.exec(page.title) ?? /[\p{L}\p{N}]/u.exec(page.host))?.[0].toUpperCase() ?? "";

function DrawnPage({ letter, hue, working, stacked, failed }: { letter: string; hue: Hue; working: boolean; stacked: boolean; failed: boolean }) {
  return (
    <>
      {stacked ? <span className="absolute inset-x-2 -top-1.25 h-5 rounded-t-lg bg-surface-2 ring-1 ring-sidebar-line" /> : null}
      <span className={cn("absolute inset-x-0 bottom-0 flex flex-col gap-1.25 overflow-hidden rounded-t-lg bg-surface px-3 pt-3 ring-1 ring-sidebar-line", stacked ? "top-0.75" : "top-0")}>
        {failed ? (
          <span className="mb-1 h-1.25 w-10 rounded-sm bg-s3-fill-2" />
        ) : (
          <span className={cn("mb-1 flex size-5.5 items-center justify-center rounded-md text-ui-sm leading-none font-semibold text-bg", HUE_SOLID[hue])}>{letter}</span>
        )}
        <span className="h-1.25 w-21 rounded-sm bg-s3-fill-2" />
        <span className="h-1.25 w-21 rounded-sm bg-s3-fill-2" />
        <span className="h-1.25 w-14 rounded-sm bg-s3-fill-2" />
        {working ? (
          <svg viewBox="0 0 16 16" className="am-page-cursor absolute top-11 left-9 size-3.75 text-hue-orange" fill="currentColor">
            <path d="M2 1.5l12 5.2-5.2 1.9L6.7 14z" />
          </svg>
        ) : null}
      </span>
    </>
  );
}

export function PageCard({ threadId, page, running }: { threadId: string; page: TurnPage; running: boolean }) {
  const meta = useThreadMeta(threadId);
  const projectId = meta?.projectId;
  const there = meta?.move?.state === "moved" ? (meta.move.peer?.name ?? null) : null;
  const able = projectId !== undefined && bridge() !== undefined;
  const failed = page.failed !== null;
  const title = page.title === "" ? page.host : page.title;
  const under = page.doing ?? page.failed ?? (page.pages > 1 ? `${page.pages} pages` : there !== null ? `On ${there}` : page.title === "" ? null : page.host);
  return (
    <button
      type="button"
      data-testid="page-card"
      data-url={page.url}
      title={page.url}
      disabled={!able}
      aria-label={[able ? `Show ${title} beside the chat` : title, under].filter(Boolean).join(", ")}
      onClick={() => {
        if (projectId !== undefined) showPage(threadId, projectId, page.url, running);
      }}
      className={cn(
        "not-prose flex h-23 w-full max-w-110 shrink-0 items-center gap-4.5 overflow-hidden rounded-xl bg-s3-fill pr-5 pl-4 text-left outline-none transition-colors duration-(--motion-fast) focus-visible:ring-2 focus-visible:ring-ring",
        able && "hover:bg-s3-fill-2",
        running && "am-enter",
      )}
    >
      <span aria-hidden className="relative h-19.5 w-31 shrink-0 self-end">
        <DrawnPage letter={letterOf(page)} hue={hueOf(page.host)} working={page.doing !== null} stacked={page.pages > 1} failed={failed} />
        <span
          className={cn(
            "absolute -right-2 bottom-2.25 flex size-6 items-center justify-center rounded-full ring-3 ring-bg",
            failed ? "bg-hue-red-bg text-hue-red" : there !== null ? "bg-hue-teal-bg text-hue-teal" : "bg-tint-fill text-tint-foreground",
          )}
        >
          <Icon name={failed ? "close" : there !== null ? "cloud" : "web"} size="sm" />
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-testid="page-card-title" className="truncate text-ui-md font-medium text-text">
          {title}
        </span>
        {under === null ? null : (
          <span data-testid="page-card-under" className="flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
            {page.doing === null ? null : <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-3 shrink-0 text-hue-orange" />}
            <span className="truncate">{under}</span>
          </span>
        )}
      </span>
      {able ? <Icon name="sidePanel" aria-hidden className="shrink-0 text-text-muted" /> : null}
    </button>
  );
}
