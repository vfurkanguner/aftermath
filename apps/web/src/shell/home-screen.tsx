import { useEffect, useState } from "react";
import { isGeneralProject, type OutsideSession } from "@aftermath/contracts";
import { RunIcon, RunLamp, threadLampState } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Composer, type ComposerFold, type ComposerTarget } from "@/chat/composer";
import { useAgents, useHasProjects, useWorkspace } from "@/data/store";
import { openFromTerminal, openThread } from "@/dock/dock-store";
import { addLocalProject } from "./add-local-project";
import { useIsHostOwner } from "@/remote/remote-config";
import { Morning, useMorning } from "@/night/night-morning";
import { openSpotlight } from "@/spotlight/spotlight-host";
import type { ProjectLists } from "./global-list-words";
import { outsideCount } from "./global-list-words";
import { useOutsideLists } from "./global-lists";
import { recentCardWords, recentChats, statusPillParts, terminalRowDetail, terminalRowText } from "./home-words";
import { activityOf, needsYouChats, nextNeedsYou, shortAgo } from "./sidebar-details";

export const HOME_TITLE = "What should we build?";
const NO_PROJECT_LINE = "Start a thread right away, or add a git project.";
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
 * Home v2 (UI v2): the screen of every new chat, before its
 * first message. Home (the dock with no chat open) and a project's draft chat both render it, so
 * the two cannot drift apart; only the composer's target differs (who keeps the project and
 * Worktree choices, and what happens once the chat exists).
 *
 * UI v3 (HomeSlack.dc.html): centred in a 680 px column over soft beams, the Aftermath mark, the
 * question, the composer, what the agents are doing, then the chats to pick up again and the
 * Claude Code sessions found in the terminal. It sizes itself to its own width (a container), not
 * the window's: a narrow split panel gets the narrow layout.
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
  const projectIds = projects.filter(({ project }) => !isGeneralProject(project)).map(({ project }) => project.id);
  const waiting = needsYouChats(projects);
  const { running } = activityOf(projects.flatMap(({ threads }) => threads));
  // "3 agents at work" and "2 need you", each on its own (HomeSlack's two quiet buttons).
  const runningPart = statusPillParts(running, 0)[0];
  const needsYouPart = statusPillParts(0, waiting.length)[0];
  const recent = recentChats(projects);
  const morning = useMorning();
  // The terminal sessions are the owner's (an owner-only RPC): a grantee's window reads none.
  const outside = useOutsideLists(projectIds, hostOwner);
  const terminal = terminalRowText(outsideCount(outside));
  const newest = newestOutside(outside);
  const terminalDetail = terminalRowDetail(newest === null ? null : shortAgo(new Date(newest).toISOString(), now));
  const [foldAnchor, setFoldAnchor] = useState<HTMLElement | null>(null);
  const anchoredFold = fold === undefined ? undefined : { ...fold, anchor: foldAnchor };

  const needsYou = waiting.length;
  const screen = (
    <div
      data-testid={testId}
      className="@container/home relative isolate flex h-full min-h-0 w-full flex-1 flex-col items-center overflow-x-hidden overflow-y-auto pt-6 pb-10"
    >
      {/*
        * UI v3 (HomeSlack.dc.html): soft beams of the text colour falling from the top right, over a
        * faint wash; still under reduced motion. Inside a layer as wide as this view, so nothing
        * widens its scrollable content (the audit's overflow-clipped).
        */}
      <div data-testid="home-dots" aria-hidden="true" className="home-beams pointer-events-none absolute inset-0 overflow-hidden">
        <div className="home-beams-tone" />
        <div className="home-beams-pool" />
        <div className="home-beam home-beam-4" />
        <div className="home-beam home-beam-2" />
        <div className="home-beam home-beam-1" />
        <div className="home-beam home-beam-3" />
        <div data-testid="home-glow" className="home-beams-bloom" />
        <div className="home-beams-edge" />
      </div>
      <div className="relative flex w-full flex-1 flex-col items-center justify-center px-12 @max-md/home:px-4">
        <div className="flex w-full max-w-170 flex-col items-center">
          <div className="flex w-full flex-col items-center text-center">
            <div data-testid="empty-thread-illustration" className="flex shrink-0 items-center justify-center text-text">
              <AftermathMark className="h-9 w-13" />
            </div>
            <h2 className="mt-5.5 text-ui-display font-bold tracking-tight text-balance text-text">{HOME_TITLE}</h2>
            {hasProjects ? null : (
              <div className="mt-5 flex flex-col items-center gap-3">
                <p className="text-ui-base text-text-muted">{NO_PROJECT_LINE}</p>
                <Button data-testid="empty-thread-action" variant="secondary" size="sm" onClick={() => addLocalProject(true)}>
                  <Icon name="folderAdd" size="sm" />
                  {ADD_PROJECT}
                </Button>
              </div>
            )}
          </div>

          {/* The unified composer, as in every chat: its first message starts the chat (even without a project). */}
          <Composer
            agents={agents}
            className="mt-6.5 max-w-none px-0 pb-0"
            fold={anchoredFold}
            target={target}
          />

          {/* What the agents are doing, quietly under the composer; "need you" opens the next one. */}
          {running === 0 && needsYou === 0 ? null : (
            <div data-testid="home-status" className="mt-3.5 flex items-center gap-0.5 text-ui-sm text-text-muted tabular-nums">
              {running === 0 ? null : (
                <span data-testid="home-status-running" className="inline-flex h-7 items-center gap-2 px-2.5">
                  <RunLamp state="running" aria-hidden="true" />
                  {runningPart}
                </span>
              )}
              {needsYou === 0 ? null : (
                <button
                  type="button"
                  data-testid="home-status-needs-you"
                  onClick={() => {
                    const next = nextNeedsYou(waiting, null);
                    if (next !== undefined) openThread(next.id, next.projectId);
                  }}
                  className="inline-flex h-7 items-center gap-2 rounded-md px-2.5 hover:bg-s3-fill hover:text-text focus-visible:outline-2 focus-visible:outline-tint"
                >
                  <RunLamp state="needs-you" aria-hidden="true" />
                  {needsYouPart}
                  <Icon name="arrowRight" size="sm" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {morning !== null ? (
            <Morning morning={morning} />
          ) : recent.length === 0 ? null : (
            <section data-testid="home-recent" aria-label={PICK_UP} className="mt-10 flex w-full flex-col gap-3">
              <div className="flex items-center gap-3">
                <h3 className="text-ui-sm font-medium text-text-muted">{PICK_UP}</h3>
                <span className="flex-1" />
                <Button
                  data-testid="home-see-all"
                  variant="ghost"
                  size="sm"
                  className="h-6 rounded-sm px-1.5 text-ui-sm font-normal text-text-muted"
                  // Every chat, searchable: the chat search (Spotlight) the sidebar opens too.
                  onClick={() => openSpotlight()}
                >
                  {SEE_ALL}
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-2 @xl/home:grid-cols-3">
                {recent.map(({ thread, projectName }) => {
                  const words = recentCardWords(thread, projectName);
                  return (
                    <button
                      key={thread.id}
                      type="button"
                      data-testid="home-recent-card"
                      data-thread-id={thread.id}
                      onClick={() => openThread(thread.id, thread.projectId)}
                      className="flex min-w-0 flex-col gap-3 rounded-card bg-surface px-3.5 pt-3 pb-3.5 text-left text-text shadow-hairline hover:bg-s3-fill focus-visible:outline-2 focus-visible:outline-tint"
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

          {/* The Claude Code sessions found in the terminal: one quiet bar (HomeSlack's bottom row). */}
          {terminal === null ? null : (
            <button
              type="button"
              data-testid="home-terminal"
              onClick={openFromTerminal}
              className="mt-6 flex h-11 w-full items-center gap-2.5 rounded-card bg-surface px-3.5 text-left shadow-hairline hover:bg-s3-fill focus-visible:outline-2 focus-visible:outline-tint"
            >
              <Icon name="fromTerminal" size="sm" className="text-text-muted" />
              <span className="min-w-0 flex-1 truncate text-ui-base text-text">{terminal}</span>
              <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{terminalDetail}</span>
              <span className="flex shrink-0 items-center gap-1 text-ui-sm font-semibold text-text">
                {OPEN}
                <Icon name="arrowRight" size="sm" />
              </span>
            </button>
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
