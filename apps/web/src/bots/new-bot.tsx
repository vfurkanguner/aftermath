import type { BotLook } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { registerInserter } from "@/chat/composer";
import { ProjectMenu } from "@/chat/project-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { lastEffortFor, newChatAgentOf, useAgents, useNewChatAgent, useProject } from "@/data/store";
import { cn } from "@/lib/utils";
import { DictationButton } from "@/voice/dictation-ui";
import { BotAvatar } from "./bot-avatar";
import { askBot, timezone } from "./bots-store";

/*
 * A new bot, before it has a job: the owner writes it, and the rest is worked out in the
 * conversation this turns into.
 */

interface Example {
  readonly role: string;
  readonly text: string;
  readonly look: BotLook;
  readonly job: string;
}
const EXAMPLES: ReadonlyArray<Example> = [
  { role: "Bug triage", text: "Sorts new issues", look: { shape: "bowls", hue: 162 }, job: "Sort new issues. Label them, close the ones we already have, and tell me what matters." },
  { role: "Release notes", text: "Writes what changed", look: { shape: "arcs", hue: 52 }, job: "Every Friday at 16:00, write what changed this week in words our users understand." },
  { role: "Dependencies", text: "Keeps packages fresh", look: { shape: "blades", hue: 256 }, job: "Every Monday at 9:00, look for outdated packages. Update the safe ones, run the tests, and tell me about the rest." },
  { role: "Night checks", text: "Runs the tests at night", look: { shape: "moon", hue: 296 }, job: "Every day at 3:00, run all the tests. Tell me only when something fails, and why." },
];
const ANSWERS: BotLook = { shape: "bubble", hue: 4 };
/** The five over the title, the middle one largest. */
const HERO: ReadonlyArray<readonly [BotLook, string]> = [
  [ANSWERS, "size-7"],
  [EXAMPLES[1]!.look, "size-11"],
  [EXAMPLES[0]!.look, "size-18"],
  [EXAMPLES[2]!.look, "size-11"],
  [EXAMPLES[3]!.look, "size-7"],
];

export function NewBot({ panelId, projectId, onProject, onCreated }: { readonly panelId: string; readonly projectId: string | null; readonly onProject: (projectId: string | null) => void; readonly onCreated: (threadId: string, projectId: string) => void }) {
  const agents = useAgents();
  const agent = newChatAgentOf(agents, useNewChatAgent());
  const project = useProject(projectId);
  const [job, setJob] = useState("");
  const [look, setLook] = useState<BotLook | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const ready = job.trim() !== "" && projectId !== null && agent !== undefined && !busy;
  const send = async (): Promise<void> => {
    if (!ready || projectId === null || agent === undefined) return;
    setBusy(true);
    setError(null);
    const model = agent.models[0]?.id ?? "default";
    const effort = lastEffortFor(agent.id, model);
    const known = agent.models[0]?.efforts?.find((e) => e === effort);
    const r = await askBot((c) => c.CreateBot({ projectId, job: job.trim(), agent: agent.id, model, timezone: timezone(), ...(known === undefined ? {} : { effort: known }), ...(look === undefined ? {} : { look }) }));
    if (r.ok) return onCreated(r.value.threadId, r.value.projectId);
    setBusy(false);
    setError(r.why);
  };
  const sendNow = useRef(send);
  sendNow.current = send;
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (asked > 0) void sendNow.current();
  }, [asked]);
  useEffect(() => {
    input.current?.focus();
    return registerInserter(panelId, (text, spaced, submit) => {
      setJob((t) => (spaced && t !== "" && !/\s$/.test(t) ? `${t} ${text}` : t + text));
      if (submit) setAsked((n) => n + 1);
      else input.current?.focus();
    });
  }, [panelId]);
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send();
  };
  return (
    <div data-testid="new-bot" className="@container/new flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto px-6 pt-[12vh] pb-10">
      <div className="flex w-full max-w-145 flex-col items-center">
        <div aria-hidden="true" className="flex items-end gap-2.5">
          {HERO.map(([l, size]) => (
            <BotAvatar key={l.shape} look={l} className={size} />
          ))}
        </div>
        <h2 className="m-0 mt-7 text-xl font-bold text-text">Give a bot one job</h2>
        <p className="m-0 mt-1.5 text-ui-md text-text-muted">It does it on its own and tells you here.</p>
        <div className="mt-7 w-full rounded-card border border-border bg-surface transition-colors focus-within:border-control-ring">
          <textarea
            ref={input}
            data-testid="new-bot-job"
            aria-label="What should it do?"
            placeholder="What should it do?"
            value={job}
            disabled={busy}
            onChange={(e) => setJob(e.target.value)}
            onKeyDown={onKeyDown}
            className="block field-sizing-content max-h-60 min-h-21 w-full resize-none bg-transparent px-5 pt-5 pb-2 text-ui-lg text-text outline-none placeholder:text-text-muted"
          />
          <div className="flex items-center gap-1 px-3 pb-3">
            <ProjectMenu projectId={projectId} onChange={onProject}>
              <Button type="button" variant="quiet" size="row" data-testid="new-bot-project">
                <Icon name="folder" size="sm" aria-hidden="true" />
                {project?.name ?? "Choose a project"}
                <Icon name="chevronDown" size="auto" className="size-3" aria-hidden="true" />
              </Button>
            </ProjectMenu>
            <span className="flex-1" />
            <DictationButton panelId={panelId} disabled={busy} />
            <Button type="button" data-testid="new-bot-send" aria-label="Give it the job" variant={ready ? "primary" : "chip"} size="icon-sm" disabled={!ready} onClick={() => void send()} className="w-10">
              <Icon name="arrowUp" />
            </Button>
          </div>
        </div>
        {error === null ? null : (
          <p role="alert" data-testid="new-bot-error" className="m-0 mt-2.5 self-start text-ui-base text-danger-text">
            {error}
          </p>
        )}
        <p className="m-0 mt-7 self-start text-ui-base text-text-muted">Or start from one of these</p>
        <div className="mt-2.5 grid w-full grid-cols-2 gap-2 @max-md/new:grid-cols-1">
          {EXAMPLES.map((x) => (
            <button
              key={x.role}
              type="button"
              data-testid="new-bot-example"
              disabled={busy}
              onClick={() => {
                setJob(x.job);
                setLook(x.look);
                input.current?.focus();
              }}
              className={cn("flex h-17 items-center gap-3.5 rounded-card border border-border bg-surface px-3.5 text-left outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50")}
            >
              <BotAvatar look={x.look} className="size-10" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-ui-md font-semibold text-text">{x.role}</span>
                <span className="truncate text-ui-base text-text-muted">{x.text}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
