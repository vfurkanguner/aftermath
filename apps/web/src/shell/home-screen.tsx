import { useEffect, useState } from "react";
import type { OutsideSession } from "@aftermath/contracts";
import { RunIcon, threadLampState } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Composer, type ComposerFold, type ComposerTarget } from "@/chat/composer";
import { useAgents, useHasProjects, useWorkspace } from "@/data/store";
import { openFromTerminal, openThread } from "@/dock/dock-store";
import { addLocalProject } from "./add-local-project";
import { useIsHostOwner } from "@/remote/remote-config";
import { openSpotlight } from "@/spotlight/spotlight-host";
import type { ProjectLists } from "./global-list-words";
import { outsideCount } from "./global-list-words";
import { useOutsideLists } from "./global-lists";
import { recentCardWords, recentChats, statusPillParts, terminalRowDetail, terminalRowText } from "./home-words";
import { activityOf, needsYouChats, nextNeedsYou, shortAgo } from "./sidebar-details";

export const HOME_TITLE = "What should we build?";
const SUBTITLE = "Start a chat and tell an agent what to work on.";
const NO_PROJECT_HINT = "Add a project to start";
const NO_PROJECT_LINE = "Add a project first: a git repository on this Mac.";
const ADD_PROJECT = "Add a project";
const PICK_UP = "Pick up where you left off";
const SEE_ALL = "See all";
const OPEN = "Open";
const AGO_TICK_MS = 60_000;

/** A new chat's composer target: what the first message starts. */
export type HomeDraftTarget = Extract<ComposerTarget, { kind: "draft" }>;

/** The current time, read again every minute (the cards' "5m"). */
const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGO_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
};

/** The newest terminal session's last write (epoch ms); null when there is none. */
const newestOutside = (lists: ProjectLists<OutsideSession>): number | null => {
  let newest: number | null = null;
  for (const { items } of lists.values()) for (const s of items ?? []) if (newest === null || s.lastModified > newest) newest = s.lastModified;
  return newest;
};

/**
 * Home v2 (UI v2, `docs/design/ui-v2/HomeV2.dc.html`): the screen of every new chat, before its
 * first message. Home (the dock with no chat open) and a project's draft chat both render it, so
 * the two cannot drift apart; only the composer's target differs (who keeps the project and
 * Worktree choices, and what happens once the chat exists).
 *
 * Pinned near the top in a 720 px column: a dot field and a soft signal glow behind the glass
 * Aftermath tile, a pill with what the agents are doing, the title and its line, the composer, the
 * chats to pick up again and the Claude Code sessions found in the terminal. It sizes itself to
 * its own width (a container), not the window's: a narrow split panel gets the narrow layout.
 */
export function HomeScreen({
  testId,
  target,
  fold,
}: {
  testId: string;
  target: HomeDraftTarget;
  /** A draft chat tab's fold (its panel's params); Home, outside any panel, has none. */
  fold?: ComposerFold | undefined;
}) {
  const hasProjects = useHasProjects();
  const workspace = useWorkspace();
  const hostOwner = useIsHostOwner();
  const agents = useAgents();
  const now = useNow();
  const projects = workspace?.projects ?? [];
  const projectIds = projects.map(({ project }) => project.id);
  const waiting = needsYouChats(projects);
  const { running } = activityOf(projects.flatMap(({ threads }) => threads));
  const [pillLead, ...pillRest] = statusPillParts(running, waiting.length);
  const recent = recentChats(projects);
  // The terminal sessions are the owner's (an owner-only RPC): a grantee's window reads none.
  const outside = useOutsideLists(projectIds, hostOwner);
  const terminal = terminalRowText(outsideCount(outside));
  const newest = newestOutside(outside);
  const terminalDetail = terminalRowDetail(newest === null ? null : shortAgo(new Date(newest).toISOString(), now));
  const [foldAnchor, setFoldAnchor] = useState<HTMLElement | null>(null);
  const anchoredFold = fold === undefined ? undefined : { ...fold, anchor: foldAnchor };

  const screen = (
    <div
      data-testid={testId}
      className="@container/home relative isolate flex h-full min-h-0 w-full flex-1 flex-col items-center overflow-x-hidden overflow-y-auto pt-6 pb-10"
    >
      {/*
        * The dots and the glow, centred over the hero (which starts 24 px down) as wide as the design
        * draws them, inside a layer as wide as this view: what reaches past its sides is cut here,
        * as before, without widening the view's scrollable content (the audit's overflow-clipped).
        */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-110 overflow-hidden">
        <div data-testid="home-dots" className="home-dots absolute -top-4 left-1/2 h-110 w-290 -translate-x-1/2" />
        <div data-testid="home-glow" className="home-glow absolute -top-24 left-1/2 h-90 w-155 max-w-[100vw] -translate-x-1/2" />
      </div>
      <div className="flex w-full justify-center px-10 @max-md/home:px-4">
        <div className="flex w-full max-w-180 flex-col items-center">
          <div className="relative flex w-full flex-col items-center pt-9 text-center">
            <div data-testid="empty-thread-illustration" className="home-tile relative flex size-21 shrink-0 items-center justify-center rounded-3xl">
              <AftermathMark gradient className="h-8 w-11.5" />
            </div>
            {pillLead === undefined ? null : (
              <button
                type="button"
                data-testid="home-status"
                disabled={waiting.length === 0}
                onClick={() => {
                  const next = nextNeedsYou(waiting, null);
                  if (next !== undefined) openThread(next.id, next.projectId);
                }}
                className="home-pill relative mt-7 inline-flex h-6.5 items-center gap-2 rounded-full pr-3 pl-2.5 text-ui-sm text-text-muted tabular-nums focus-visible:outline-2 focus-visible:outline-tint disabled:cursor-default"
              >
                <span aria-hidden="true" className="home-pill-dot size-1.5 shrink-0 rounded-full" />
                <span className="text-text">{pillLead}</span>
                {pillRest.map((part) => (
                  <span key={part} className="contents">
                    <span aria-hidden="true">·</span>
                    <span>{part}</span>
                  </span>
                ))}
              </button>
            )}
            <h2 className="home-title relative mt-4.5 font-semibold text-balance">{HOME_TITLE}</h2>
            <p className="relative mt-3 text-ui-lg leading-5.5 text-text-muted">{SUBTITLE}</p>
            {hasProjects ? null : (
              <div className="relative mt-5 flex flex-col items-center gap-3">
                <p className="text-ui-base text-text-muted">{NO_PROJECT_LINE}</p>
                <Button data-testid="empty-thread-action" variant="secondary" size="sm" onClick={() => addLocalProject(true)}>
                  <Icon name="folderAdd" size="sm" />
                  {ADD_PROJECT}
                </Button>
              </div>
            )}
          </div>

          {/* The unified composer, as in every chat: its first message starts the chat. */}
          <Composer
            agents={agents}
            // No project yet: nothing to start a chat in, and the composer says so.
            blockedHint={target.projectId === null ? NO_PROJECT_HINT : undefined}
            className="mt-8 max-w-none px-0 pb-0"
            fold={anchoredFold}
            target={target}
          />

          {recent.length === 0 && terminal === null ? null : (
            <div className="mt-10 flex w-full flex-col gap-3.5">
              {recent.length === 0 ? null : (
                <section data-testid="home-recent" aria-label={PICK_UP} className="flex w-full flex-col gap-3.5">
                  <div className="flex items-center gap-3">
                    <h3 className="text-ui-sm font-normal text-text-muted">{PICK_UP}</h3>
                    <div aria-hidden="true" className="home-rule h-px flex-1" />
                    <Button
                      data-testid="home-see-all"
                      variant="ghost"
                      size="sm"
                      className="h-6 rounded-sm px-1.5 text-ui-sm font-normal text-text-muted"
                      // Every chat, searchable: the chat search (Spotlight) the rail opens too.
                      onClick={() => openSpotlight()}
                    >
                      {SEE_ALL}
                    </Button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 @xl/home:grid-cols-3">
                    {recent.map(({ thread, projectName }) => {
                      const words = recentCardWords(thread, projectName);
                      return (
                        <button
                          key={thread.id}
                          type="button"
                          data-testid="home-recent-card"
                          data-thread-id={thread.id}
                          onClick={() => openThread(thread.id, thread.projectId)}
                          className="home-card flex min-w-0 flex-col gap-3.5 rounded-xl bg-surface px-4 pt-3.5 pb-4 text-left text-text focus-visible:outline-2 focus-visible:outline-tint"
                        >
                          <span className="flex w-full items-center gap-2 text-ui-sm text-text-muted">
                            <RunIcon state={threadLampState(thread.status)} idleIcon="chat" aria-hidden="true" />
                            <span title={words.status} className="min-w-0 flex-1 truncate">{words.status}</span>
                            <span className="font-mono text-ui-xs tabular-nums">{shortAgo(thread.updatedAt, now)}</span>
                          </span>
                          <span className="flex w-full min-w-0 flex-col gap-1">
                            <span title={thread.title} className="truncate text-ui-base font-medium">{thread.title}</span>
                            <span title={words.activity} className="truncate text-ui-sm text-text-muted">{words.activity}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {terminal === null ? null : (
                <button
                  type="button"
                  data-testid="home-terminal"
                  onClick={openFromTerminal}
                  className="mt-1 flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left hover:bg-control-hover focus-visible:outline-2 focus-visible:outline-tint"
                >
                  <Icon name="fromTerminal" size="sm" className="text-text-muted" />
                  <span className="min-w-0 flex-1 truncate text-ui-base text-text">{terminal}</span>
                  <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{terminalDetail}</span>
                  <span className="home-open flex shrink-0 items-center gap-1 text-ui-sm">
                    {OPEN}
                    <Icon name="arrowRight" size="sm" />
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
  if (fold === undefined) return screen;
  // A draft tab: its composer sits mid-screen, so its folded button floats at the panel's bottom
  // right (a box outside the scrolling view, as a thread has it), not over the title.
  return (
    <div className="relative flex h-full min-h-0 w-full flex-1 flex-col">
      {screen}
      <div ref={setFoldAnchor} data-testid="composer-fold-anchor" className="absolute right-0 bottom-0 size-0" />
    </div>
  );
}
