import type { StartedBy } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useThreadSelector } from "@/data/use-thread";
import { longAgo } from "@/shell/sidebar-details";
import { EVENT_ICON, useStartedBy } from "./arrivals-store";
import { CallBody, openWeb } from "./event-picker";

/* What started a thread from outside, in place of the message the automation wrote for the agent. */

/** What started the thread, on its first turn only. */
export const useSource = (threadId: string, turnId: string): StartedBy | undefined => {
  const started = useStartedBy(threadId);
  const first = useThreadSelector(threadId, (view) => view.turns[0]?.turnId);
  return first === turnId ? started : undefined;
};

const did = (s: StartedBy): string =>
  s.kind === "slack" ? `in ${s.place}` : s.kind === "issue" ? `opened issue #${s.number}` : s.kind === "pull-request" ? `pull request #${s.number}` : "called";
const OPEN = { slack: "Open in Slack", issue: "Open issue", "pull-request": "Open pull request", webhook: "" } as const;

export function SourceCard({ source }: { readonly source: StartedBy }) {
  const { url } = source;
  const body = source.body.trim();
  return (
    <section data-testid="thread-source" data-kind={source.kind} aria-label="What started this thread" className="w-full rounded-card border border-border bg-surface px-4 py-3">
      <div className="flex min-h-7 items-center gap-2.5 text-ui-base text-text-muted">
        <Icon name={EVENT_ICON[source.kind]} size="sm" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          <b className="font-medium text-text">{source.who}</b> {did(source)}, {longAgo(new Date(source.at).toISOString(), Date.now())}
        </span>
        {url === null || !url.startsWith("https://") ? null : (
          <Button variant="quiet" size="row" className="px-2.5" onClick={() => openWeb(url)}>
            <Icon name="external" size="sm" aria-hidden="true" />
            {OPEN[source.kind]}
          </Button>
        )}
      </div>
      <div className="mt-1.5 pl-6.5 text-ui-lg text-text">
        {source.kind === "webhook" ? (
          <CallBody body={source.body} />
        ) : source.kind === "slack" ? (
          <p className="m-0 line-clamp-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{body}</p>
        ) : (
          <>
            <p className="m-0 [overflow-wrap:anywhere]">{source.title}</p>
            {body === "" ? null : <p className="m-0 mt-1 line-clamp-3 text-ui-base whitespace-pre-wrap text-text-muted [overflow-wrap:anywhere]">{body}</p>}
          </>
        )}
      </div>
    </section>
  );
}

/** After the reply, once Slack has it. */
export function AnsweredInSlack({ source }: { readonly source: StartedBy | undefined }) {
  if (source?.answered !== true) return null;
  return (
    <span data-testid="answered-in-slack" className="flex items-center gap-2 text-ui-base text-text-muted">
      <Icon name="slack" size="sm" aria-hidden="true" />
      Answered {source.who} in Slack
    </span>
  );
}
