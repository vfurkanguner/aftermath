import "./cloud-window.css";
import { MACHINES_COPY, type SignInAgent } from "@aftermath/contracts";
import type { CSSProperties } from "react";
import { AftermathMark } from "@/chat/aftermath-mark";
import { AgentLogoMark } from "@/components/agent-logo";
import { Icon } from "@/components/ui/icon";

/*
 * What Aftermath Cloud does, shown instead of told: the Mac is closed, agents finish their threads
 * on the cloud host, and the iPhone says when one is ready. Under Reduce Motion it stands still on
 * the finished picture.
 */

const COPY = MACHINES_COPY.cloudBuy.scene;

interface Job {
  readonly agent: SignInAgent;
  readonly title: string;
  readonly doing: string;
  readonly added: string;
  readonly removed: string;
  /** How far into the round it finishes, from the round's own moment, in seconds; null: still working. */
  readonly at: number | null;
}

const JOBS: readonly Job[] = [
  { agent: "claude", title: "Rework the share dialog", doing: "Editing 6 files", added: "+128", removed: "−34", at: -1.2 },
  { agent: "codex", title: "Fix the checkout tests", doing: "Running tests", added: "+42", removed: "−17", at: 1.2 },
  { agent: "antigravity", title: "Migrate the database", doing: "Checking the plan", added: "", removed: "", at: null },
  { agent: "claude", title: "Write the release notes", doing: "Reading 14 commits", added: "+56", removed: "−3", at: 0 },
  { agent: "codex", title: "Import issues from Jira", doing: "Building", added: "+204", removed: "−11", at: 2.6 },
];

function JobRow({ job }: { readonly job: Job }) {
  return (
    <div className="cloud-scene-job" data-done={job.at === null ? undefined : ""} style={job.at === null ? undefined : ({ "--at": `${job.at}s` } as CSSProperties)}>
      <span className="cloud-scene-logo">
        <AgentLogoMark agent={job.agent} size="md" />
      </span>
      <span className="min-w-0 flex-1">
        <b>{job.title}</b>
        <span className="cloud-scene-state">
          <small className="cloud-scene-doing">{job.doing}</small>
          {job.at === null ? null : (
            <small className="cloud-scene-ready">
              {COPY.ready}
              <em>{job.added}</em>
              <em>{job.removed}</em>
            </small>
          )}
        </span>
      </span>
      <span className="cloud-scene-mark">
        <span className="cloud-scene-spin cloud-scene-doing" />
        {job.at === null ? null : (
          <span className="cloud-scene-check cloud-scene-ready">
            <Icon name="check" size="auto" className="size-3" />
          </span>
        )}
      </span>
    </div>
  );
}

export function CloudScene({ agents, project }: { readonly agents: number; readonly project?: string | undefined }) {
  const large = agents > 4;
  return (
    <div className="cloud-scene" data-large={large ? "" : undefined} role="img" aria-label={COPY.label}>
      <div className="cloud-scene-places">
        <span className="cloud-scene-place" data-off="">
          <Icon name="computer" size="lg" />
          <span>
            <b>{COPY.mac}</b>
            <small>{COPY.closed}</small>
          </span>
        </span>
        <span className="cloud-scene-line">
          <i />
        </span>
        <span className="cloud-scene-place">
          <Icon name="cloud" size="lg" />
          <span>
            <b>{COPY.host}</b>
            <small>
              <i className="cloud-scene-lamp" />
              {COPY.working}
            </small>
          </span>
        </span>
      </div>
      <div className="cloud-scene-screen">
        <div className="cloud-scene-head">
          <b className="truncate">{project ?? COPY.project}</b>
          <small>{COPY.agents.replace("{n}", String(agents))}</small>
        </div>
        {JOBS.slice(0, large ? 5 : 4).map((job) => (
          <JobRow key={job.title} job={job} />
        ))}
        {large ? <div className="cloud-scene-more">{COPY.more}</div> : null}
      </div>
      <div className="cloud-scene-note">
        <span className="cloud-scene-app">
          <AftermathMark className="w-5.5" />
        </span>
        <span className="min-w-0 flex-1">
          <b>{JOBS[1]!.title}</b>
          <small>{COPY.ready}</small>
        </span>
        <small className="flex! items-center gap-1 self-start">
          <Icon name="phone" size="sm" />
          {COPY.phone}
        </small>
      </div>
    </div>
  );
}

const MINI: readonly { readonly agent: SignInAgent; readonly width: string; readonly done: boolean }[] = [
  { agent: "claude", width: "w-11", done: true },
  { agent: "codex", width: "w-8", done: true },
  { agent: "antigravity", width: "w-10", done: false },
];

/** The scene in small, beside "Add Aftermath Cloud". */
export function CloudMini() {
  return (
    <span aria-hidden="true" className="cloud-promo-art">
      <span className="cloud-mini">
        {MINI.map((m) => (
          <div key={m.agent}>
            <span className="cloud-scene-logo">
              <AgentLogoMark agent={m.agent} size="sm" />
            </span>
            <i className={m.width} />
            {m.done ? (
              <span className="cloud-scene-check">
                <Icon name="check" size="auto" className="size-2.5" />
              </span>
            ) : (
              <span className="cloud-scene-spin" />
            )}
          </div>
        ))}
      </span>
    </span>
  );
}
