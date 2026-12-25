import type { EndedJob } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { send } from "@/data/store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { openInEditorLater } from "@/side/editor/open-later";
import { endedLine, findOutWhy, jobToFollowUp, logInCheckout, runAgain } from "./job-text";

/*
 * A background job that ended, in its thread (Background-finished.dc.html): one quiet line, which
 * opens to what it printed last and, a step further, its command. The agent's own words follow it.
 */

const LINK = "inline-flex items-center gap-1.5 rounded-sm outline-none hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50";
const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const COPIED_MS = 1_500;

function Copy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button type="button" data-testid="job-copy" className={LINK} onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function JobEnded({ threadId, job }: { threadId: string; job: EndedJob }) {
  const [open, setOpen] = useState(false);
  const [command, setCommand] = useState(false);
  const log = logInCheckout(job.logFile);
  return (
    <div className="flex flex-col gap-3" data-testid="job-ended" data-state={job.state}>
      <button type="button" data-testid="job-ended-toggle" aria-expanded={open} className={cn(LINK, "h-6 self-start text-ui-base text-text-muted")} onClick={() => setOpen(!open)}>
        {endedLine(job)}
        <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" aria-hidden="true" />
      </button>
      {open ? (
        <div data-testid="job-details" className="flex flex-col gap-2 rounded-lg border border-sidebar-line bg-surface px-4 pt-3 pb-3.5">
          {/* It neither finished nor was stopped by anyone here: why, first. */}
          {job.state === "died" && job.reason !== undefined ? <p className="m-0 text-ui-base text-text">{upperFirst(job.reason)}.</p> : null}
          <div className="flex items-center text-ui-sm text-text-muted">
            {job.output === undefined ? "It printed nothing" : "What it printed last"}
            <span className="ml-auto inline-flex gap-3.5 font-medium text-text">
              {job.output === undefined ? null : <Copy text={job.output} />}
              {log === null ? null : (
                <button type="button" data-testid="job-open-log" className={LINK} onClick={() => openInEditorLater({ threadId, path: log, line: null })}>
                  Open full log
                </button>
              )}
            </span>
          </div>
          {job.output === undefined ? null : (
            <pre data-testid="job-output" className="m-0 max-h-60 overflow-auto font-mono text-ui-sm break-words whitespace-pre-wrap text-text">
              {job.output}
            </pre>
          )}
          <button type="button" data-testid="job-command-toggle" aria-expanded={command} className={cn(LINK, "mt-1 self-start text-ui-sm text-text-muted")} onClick={() => setCommand(!command)}>
            {command ? "Hide the command" : "Show the command"}
            <Icon name={command ? "chevronDown" : "chevronRight"} size="sm" aria-hidden="true" />
          </button>
          {command ? <code className="font-mono text-ui-sm break-words text-text">{job.command}</code> : null}
        </div>
      ) : null}
    </div>
  );
}

/** After the agent said what a failed job came to: ask why, or have it run again. The thread's last turn only. */
export function JobFollowUp({ threadId, turn }: { threadId: string; turn: TurnView }) {
  const job = useThreadSelector(threadId, useCallback((view: ThreadView) => (view.turns.at(-1)?.turnId === turn.turnId ? jobToFollowUp(view.turns) : null), [turn.turnId]));
  const [sending, setSending] = useState(false);
  if (job === null) return null;
  const ask = (text: string): void => {
    setSending(true);
    void send(threadId, text).finally(() => setSending(false));
  };
  return (
    <div data-testid="job-follow-up" className="mt-2 flex flex-wrap gap-2">
      <Button size="sm" variant="primary" data-testid="job-find-out-why" disabled={sending} onClick={() => ask(findOutWhy(job))}>
        Find out why
      </Button>
      <Button size="sm" variant="chip" data-testid="job-run-again" disabled={sending} onClick={() => ask(runAgain(job))}>
        Run it again
      </Button>
    </div>
  );
}
