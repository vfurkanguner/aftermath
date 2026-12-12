import { useEffect, useState } from "react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { AgentMark } from "@/components/agent-mark";
import { RunLamp, threadLampState } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { insertIntoComposer } from "@/chat/composer";
import { useHasProjects, useWorkspace } from "@/data/store";
import { activeProjectId, addProjectAndOpen, openDraft, openFromTerminal, openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useIsHostOwner } from "@/remote/remote-config";
import { outsideCount } from "./global-list-words";
import { useOutsideLists } from "./global-lists";
import { recentChats, statusPillText, terminalRowText } from "./home-words";
import { activityOf, needsYouChats, nextNeedsYou, shortAgo } from "./sidebar-details";

const TITLE = "What should we build?";
const NO_PROJECT_HINT = "Add a project to start";
const NO_PROJECT_LINE = "Add a project first: a git repository on this Mac.";
const ADD_PROJECT = "Add a project";
const PLACEHOLDER = "Ask Claude to build, fix or explain something";
const PICK_UP = "Pick up where you left off";
const AGO_TICK_MS = 60_000;

/** Aftermath's mark (apps/desktop/build/icon.svg without its tile): a sun clearing the horizon. */
function AftermathMark({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="256 380 512 348" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeLinecap="round">
      <path d="M352 560 A160 160 0 0 1 672 560" strokeWidth="36" />
      <path d="M276 560 H748" strokeWidth="36" />
      <path d="M372 640 H652" strokeWidth="28" strokeOpacity="0.6" />
      <path d="M444 708 H580" strokeWidth="24" strokeOpacity="0.3" />
      <path d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** The current time, read again every minute (the cards' "5m ago"). */
const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGO_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
};

/**
 * Home v2 (UI v2, Goal 2): what the dock shows with no chat open. A dot field and a soft glow
 * behind the glass Aftermath tile, a pill with what the agents are doing, the title, a composer
 * that starts a chat in the active project, the chats to pick up again and the Claude Code
 * sessions found in the terminal.
 */
export function EmptyThread() {
  const hasProjects = useHasProjects();
  const workspace = useWorkspace();
  const hostOwner = useIsHostOwner();
  const now = useNow();
  const projects = workspace?.projects ?? [];
  const projectIds = projects.map(({ project }) => project.id);
  const waiting = needsYouChats(projects);
  const { running } = activityOf(projects.flatMap(({ threads }) => threads));
  const pill = statusPillText(running, waiting.length);
  const recent = recentChats(projects);
  // The terminal sessions are the owner's (an owner-only RPC): a grantee's window reads none.
  const terminal = terminalRowText(outsideCount(useOutsideLists(projectIds, hostOwner)));
  const [text, setText] = useState("");

  const targetProject = (): string | undefined => activeProjectId() ?? projects[0]?.project.id;
  // Enter hands the words to a new chat in the active (else first) project, which sends them.
  const submit = () => {
    const words = text.trim();
    const projectId = targetProject();
    if (words === "" || projectId === undefined) return;
    const panelId = openDraft(projectId, { focusComposer: true });
    if (panelId === null) return;
    insertIntoComposer(panelId, words, false, true);
    setText("");
  };

  return (
    <div data-testid="empty-thread" className="relative isolate flex h-full min-h-0 w-full flex-1 flex-col items-center overflow-hidden">
      <div aria-hidden="true" data-testid="home-dots" className="home-dots pointer-events-none absolute inset-0 -z-10" />
      <div aria-hidden="true" data-testid="home-glow" className="home-glow pointer-events-none absolute inset-x-0 top-0 -z-10 h-1/2" />
      <div className="flex min-h-0 w-full max-w-3xl flex-1 flex-col items-center justify-center gap-6 overflow-y-auto px-6 py-8">
        <div className="flex flex-col items-center gap-4 text-center">
          <div data-testid="empty-thread-illustration" className="home-tile flex size-14 shrink-0 items-center justify-center rounded-2xl text-text">
            <AftermathMark className="size-8" />
          </div>
          {pill === null ? null : (
            <button
              type="button"
              data-testid="home-status"
              disabled={waiting.length === 0}
              onClick={() => {
                const next = nextNeedsYou(waiting, null);
                if (next !== undefined) openThread(next.id, next.projectId);
              }}
              className="flex h-7 items-center gap-2 rounded-full border border-border bg-surface/60 px-3 text-ui-sm text-text-muted backdrop-blur-sm enabled:hover:text-text focus-visible:outline-2 focus-visible:outline-tint disabled:cursor-default"
            >
              <StatusDot tone={running > 0 ? "running" : "waiting"} className={cn(running > 0 && "animate-pulse")} />
              <span className="tabular-nums">{pill}</span>
              {waiting.length === 0 ? null : <Icon name="arrowRight" size="sm" />}
            </button>
          )}
          <h2 className="home-title text-3xl font-semibold tracking-tight">{TITLE}</h2>
          {hasProjects ? null : (
            <>
              <p className="text-ui-base text-text-muted">{NO_PROJECT_LINE}</p>
              <Button data-testid="empty-thread-action" variant="secondary" size="sm" onClick={() => void addProjectAndOpen(true)}>
                <Icon name="folderAdd" size="sm" />
                {ADD_PROJECT}
              </Button>
            </>
          )}
        </div>

        <div data-testid="composer" className="w-full">
          <PromptInput
            onSubmit={submit}
            className="home-composer rounded-2xl border border-border bg-surface shadow-none [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
          >
            <PromptInputBody>
              <PromptInputTextarea
                data-testid="home-composer-input"
                placeholder={PLACEHOLDER}
                value={text}
                disabled={!hasProjects}
                onChange={(e) => setText(e.currentTarget.value)}
              />
            </PromptInputBody>
            <PromptInputFooter>
              <PromptInputTools />
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <PromptInputSubmit
                      data-testid="composer-send"
                      disabled={!hasProjects || text.trim() === ""}
                      className="rounded-full bg-accent text-accent-foreground"
                    />
                  </span>
                </TooltipTrigger>
                <TooltipContent>{hasProjects ? "Start a chat" : NO_PROJECT_HINT}</TooltipContent>
              </Tooltip>
            </PromptInputFooter>
          </PromptInput>
        </div>

        {recent.length === 0 ? null : (
          <section data-testid="home-recent" aria-label={PICK_UP} className="flex w-full flex-col gap-2">
            <h3 className="text-ui-sm font-medium text-text-muted">{PICK_UP}</h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {recent.map(({ thread, projectName }) => (
                <button
                  key={thread.id}
                  type="button"
                  data-testid="home-recent-card"
                  data-thread-id={thread.id}
                  onClick={() => openThread(thread.id, thread.projectId)}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-surface/70 p-3 text-left backdrop-blur-sm hover:border-text-muted focus-visible:outline-2 focus-visible:outline-tint"
                >
                  <div className="flex items-center gap-2">
                    <AgentMark kind={thread.agent} className="size-5" />
                    <span className="min-w-0 flex-1 truncate text-ui-sm text-text-muted">{projectName}</span>
                    <RunLamp state={threadLampState(thread.status)} />
                  </div>
                  <span className="line-clamp-2 text-ui-base font-medium text-text">{thread.title}</span>
                  <span className="text-ui-xs text-text-muted tabular-nums">{shortAgo(thread.updatedAt, now)}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {terminal === null ? null : (
          <button
            type="button"
            data-testid="home-terminal"
            onClick={openFromTerminal}
            className="flex w-full items-center gap-3 rounded-xl border border-border bg-surface/70 px-3 py-2 text-left backdrop-blur-sm hover:border-text-muted focus-visible:outline-2 focus-visible:outline-tint"
          >
            <Icon name="fromTerminal" className="text-text-muted" />
            <span className="flex-1 text-ui-base text-text">{terminal}</span>
            <span className="text-ui-sm text-text-muted">Continue</span>
            <Icon name="chevronRight" size="sm" className="text-text-muted" />
          </button>
        )}
      </div>
    </div>
  );
}
