import { useMemo, useState } from "react";
import { useMoves } from "@/chat/use-moves";
import { respond, useAnsweredThere, useWorkspace } from "@/data/store";
import { type Arrival } from "@aftermath/contracts";
import { answerArrivals, arrivalWords, EVENT_ICON, useWaitingArrivals } from "@/automations/arrivals-store";
import { openThread } from "@/dock/dock-store";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { NEEDS_YOU_ICON, type NeedsYouItem, needsYouItems, withThere } from "./needs-you-items";
import { shortAgo } from "./sidebar-details";
import { SidebarIconButton } from "./sidebar-panel";

/*
 * The needs-you bell in the sidebar's header (Needs-you-items.dc.html): a count while something
 * waits, in every project; its popover says what each one asks, with the button that answers it.
 * While the sidebar is hidden the top bar shows the same bell beside the sidebar toggle, only when
 * something waits.
 */

/** The row's quiet button (28 px); `solid` for the answer itself. */
const ACTION = "h-7 shrink-0 rounded-md px-2.5 text-ui-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/**
 * One waiting thing. Its title opens the thread. Allow first shows the whole command, path or
 * address (the words above it are the agent's own), then allows it.
 */
function Row({ item, now, onOpen }: { readonly item: NeedsYouItem; readonly now: number; readonly onOpen: () => void }) {
  const [asked, setAsked] = useState<string | null>(null);
  const ask = item.ask;
  const showing = ask !== undefined && asked === ask.requestId;
  const answer = (decision: "approve" | "deny") => {
    if (ask === undefined) return;
    setAsked(null);
    void respond(item.threadId, ask.requestId, decision);
  };
  return (
    <div data-testid="sidebar-needs-you-item" data-thread-id={item.threadId} data-tone={item.tone} className="rounded-lg hover:bg-s3-fill">
      <div className="flex min-h-14.5 items-center gap-3 pr-2 pl-2.5">
        <button
          type="button"
          data-testid="sidebar-needs-you-row"
          data-thread-id={item.threadId}
          title={`${item.title} · ${item.projectName}`}
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <Icon name={NEEDS_YOU_ICON[item.tone]} size="md" aria-hidden="true" className={item.tone === "failed" ? "text-status-danger" : "text-text-muted"} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-ui-base font-medium text-text">{item.title}</span>
            <span data-testid="sidebar-needs-you-text" className="truncate text-ui-sm text-text-muted">
              {item.text}
            </span>
          </span>
          <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{shortAgo(item.updatedAt, now)}</span>
        </button>
        {showing ? null : (
          <button
            type="button"
            data-testid="sidebar-needs-you-action"
            aria-label={`${item.action}: ${item.title}`}
            onClick={ask === undefined ? onOpen : () => setAsked(ask.requestId)}
            className={cn(ACTION, "bg-s3-fill text-text hover:bg-s3-fill-2")}
          >
            {item.action}
          </button>
        )}
      </div>
      {showing ? (
        <div data-testid="sidebar-needs-you-ask" className="flex flex-col gap-2 px-2.5 pb-2.5">
          <pre tabIndex={0} aria-label="What it wants to do" className="m-0 max-h-40 overflow-auto rounded-md bg-s3-fill px-2.5 py-2 font-mono text-ui-xs whitespace-pre-wrap text-text [overflow-wrap:anywhere]">
            {ask.detail}
          </pre>
          <div className="flex justify-end gap-1.5">
            <button type="button" data-testid="sidebar-needs-you-deny" onClick={() => answer("deny")} className={cn(ACTION, "text-text-muted hover:bg-s3-fill hover:text-text")}>
              Don’t allow
            </button>
            <button type="button" data-testid="sidebar-needs-you-allow" autoFocus onClick={() => answer("approve")} className={cn(ACTION, "bg-text text-bg hover:bg-text/90")}>
              Allow
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Someone else's message, issue or call that wants to start work. */
function ArrivalRow({ arrival, now }: { readonly arrival: Arrival; readonly now: number }) {
  const { title, text } = arrivalWords(arrival);
  return (
    <div data-testid="needs-you-arrival" data-kind={arrival.kind} title={arrival.taskTitle} className="flex min-h-14.5 items-center gap-3 rounded-lg pr-2 pl-2.5 hover:bg-s3-fill">
      <Icon name={EVENT_ICON[arrival.kind]} size="md" aria-hidden="true" className="text-text-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-medium text-text">{title}</span>
        <span title={arrival.title} className="truncate text-ui-sm text-text-muted">
          {text}
        </span>
      </span>
      <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{shortAgo(new Date(arrival.at).toISOString(), now)}</span>
      <span className="flex shrink-0 gap-1">
        <button type="button" data-testid="needs-you-arrival-no" aria-label={`Don’t start: ${arrival.title}`} onClick={() => answerArrivals([arrival.id], false)} className={cn(ACTION, "text-text-muted hover:bg-s3-fill-2 hover:text-text")}>
          No
        </button>
        <button type="button" data-testid="needs-you-arrival-start" aria-label={`Start: ${arrival.title}`} onClick={() => answerArrivals([arrival.id], true)} className={cn(ACTION, "bg-text text-bg hover:bg-text/90")}>
          Start
        </button>
      </span>
    </div>
  );
}

export function NeedsYouBell({ place = "sidebar" }: { readonly place?: "sidebar" | "top-bar" }) {
  const topBar = place === "top-bar";
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const moves = useMoves(!isRemoteWindow());
  const answered = useAnsweredThere();
  const waiting = useMemo(() => needsYouItems(withThere(workspace?.projects ?? [], moves, answered), Date.now()), [workspace, moves, answered]);
  const arrivals = useWaitingArrivals();
  const n = waiting.length + arrivals.length;
  const now = Date.now();
  if (topBar && n === 0 && !open) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <SidebarIconButton
              testId={`${place}-needs-you`}
              data-count={n}
              label={n === 0 ? "Needs you: nothing waiting" : `Needs you, ${n}`}
              icon="notifications"
              className={cn(topBar && "size-7 rounded-md", open && "bg-s3-fill-2 text-text")}
            >
              {n === 0 ? null : (
                <span
                  data-testid={`${place}-needs-you-count`}
                  aria-hidden="true"
                  className={cn(
                    "absolute top-0 -right-px flex h-3.75 min-w-3.75 items-center justify-center rounded-full bg-text px-1 text-ui-xs font-semibold text-bg tabular-nums ring-2",
                    topBar ? "ring-shell-chrome" : "ring-sidebar",
                  )}
                >
                  {n}
                </span>
              )}
            </SidebarIconButton>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Needs you</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        data-testid="sidebar-needs-you-popover"
        aria-label="Needs you"
        className={cn("flex max-w-full flex-col rounded-xl p-1.5", n === 0 ? "w-80" : "w-100")}
      >
        <div className="flex h-8.5 items-center gap-1.75 px-2.5 text-ui-base font-semibold text-text">
          Needs you
          {n === 0 ? null : <span className="font-normal text-text-muted tabular-nums">{n}</span>}
        </div>
        {n === 0 ? (
          <div data-testid="sidebar-needs-you-empty" className="px-2.5 pb-2 text-ui-sm text-text-muted">
            Nothing is waiting for you.
          </div>
        ) : (
          <div className="flex max-h-120 flex-col overflow-y-auto">
            {arrivals.map((a) => (
              <ArrivalRow key={a.id} arrival={a} now={now} />
            ))}
            {waiting.map((item) => (
              <Row
                key={item.threadId}
                item={item}
                now={now}
                onOpen={() => {
                  setOpen(false);
                  openThread(item.threadId, item.projectId);
                }}
              />
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
