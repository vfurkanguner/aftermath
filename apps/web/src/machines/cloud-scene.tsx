import "./cloud-window.css";
import { MACHINES_COPY, type SignInAgent } from "@aftermath/contracts";
import type { CSSProperties, ReactNode } from "react";
import { AftermathMark } from "@/chat/aftermath-mark";
import { AgentLogoMark } from "@/components/agent-logo";
import { Icon } from "@/components/ui/icon";
import type { CloudStage } from "./cloud-setup";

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

function Places({ mac, cloud, line }: { readonly mac: ReactNode; readonly cloud: ReactNode; readonly line: "still" | "moves" | "off" }) {
  return (
    <div className="cloud-scene-places">
      {mac}
      <span className="cloud-scene-line" data-off={line === "off" ? "" : undefined}>
        {line === "moves" ? <i /> : null}
      </span>
      {cloud}
    </div>
  );
}

function Place({ icon, name, state, lamp, off = false }: { readonly icon: "computer" | "cloud"; readonly name: string; readonly state: string; readonly lamp?: "good" | "wait" | "bad" | undefined; readonly off?: boolean }) {
  return (
    <span className="cloud-scene-place" data-off={off ? "" : undefined}>
      <Icon name={icon} size="lg" />
      <span>
        <b>{name}</b>
        <small>
          {lamp === undefined ? null : <i className="cloud-scene-lamp" data-tone={lamp} />}
          {state}
        </small>
      </span>
    </span>
  );
}

/** From the payment on: this Mac, the host and the waiting message as they are now, and the places still free. */
export function CloudSceneNow({
  stage,
  agents,
  project,
  text,
  agent,
}: {
  readonly stage: Exclude<CloudStage, "pick">;
  /** How many work at once there; null: not known here. */
  readonly agents: number | null;
  readonly project: string | null;
  /** The message that waits; "": none. */
  readonly text: string;
  readonly agent: SignInAgent | undefined;
}) {
  const copy = MACHINES_COPY.cloudBuy.live;
  const host = MACHINES_COPY.cloudBuy.hostName;
  const now = copy[stage === "agents" ? "connect" : stage];
  const job = now.job.replace("{agent}", agent === undefined ? copy.connect.anyAgent : MACHINES_COPY.cloudBuy.agents.labels[agent]);
  const large = agents !== null && agents > 4;
  const rows = Math.min(agents ?? 4, large ? 5 : 4);
  const waiting = text !== "";
  const lamp = ({ pay: undefined, start: "wait", failed: "bad", agents: "good", ready: "good" } as const)[stage];
  return (
    <div className="cloud-scene" data-testid="cloud-scene-now" data-large={large ? "" : undefined} role="img" aria-label={[`${COPY.mac}: ${now.mac}`, `${host}: ${now.cloud}`, ...(waiting ? [`${text}: ${job}`] : [])].join(". ")}>
      <Places
        mac={<Place icon="computer" name={COPY.mac} state={now.mac} />}
        line={stage === "pay" || stage === "failed" ? "off" : stage === "agents" ? "still" : "moves"}
        cloud={<Place icon="cloud" name={host} state={now.cloud} lamp={lamp} off={stage === "pay"} />}
      />
      <div className="cloud-scene-screen">
        <div className="cloud-scene-head">
          <b className="truncate">{project ?? host}</b>
          {agents === null ? null : <small className="shrink-0">{copy.agents.replace("{n}", String(agents))}</small>}
        </div>
        {waiting ? (
          <div className="cloud-scene-job">
            <span className="cloud-scene-logo">{agent === undefined ? <AftermathMark className="w-4.5" /> : <AgentLogoMark agent={agent} size="md" />}</span>
            <span className="min-w-0 flex-1">
              <b className="truncate">{text}</b>
              <small>{job}</small>
            </span>
            {stage === "start" ? <span className="cloud-scene-spin" /> : null}
          </div>
        ) : null}
        {Array.from({ length: rows - (waiting ? 1 : 0) }, (_, i) => (
          <div key={i} className="cloud-scene-job" data-free="">
            <span className="cloud-scene-logo" />
            {copy.free}
          </div>
        ))}
        {agents !== null && agents > rows ? <div className="cloud-scene-more">{copy.more.replace("{n}", String(agents - rows))}</div> : null}
      </div>
    </div>
  );
}

export function CloudScene({ agents, project }: { readonly agents: number; readonly project?: string | undefined }) {
  const large = agents > 4;
  return (
    <div className="cloud-scene" data-large={large ? "" : undefined} role="img" aria-label={COPY.label}>
      <Places mac={<Place icon="computer" name={COPY.mac} state={COPY.closed} off />} line="moves" cloud={<Place icon="cloud" name={COPY.host} state={COPY.working} lamp="good" />} />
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
