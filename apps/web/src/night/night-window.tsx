import { NIGHT_COPY, type Thread } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { isSignInAgent } from "@/chat/draft-machine";
import { fill, isLiveMove } from "@/chat/moves";
import { useMachines } from "@/chat/move-targets";
import { blockedBy } from "@/chat/machine-groups";
import { activityLabel } from "@/chat/step-line";
import { useMoves } from "@/chat/use-moves";
import { Button } from "@/components/ui/button";
import { CheckBox } from "@/components/ui/check-box";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { useDiffSummary } from "@/data/diff";
import { useAgents, useThreadMeta, useWorkspace } from "@/data/store";
import type { ThreadView } from "@/data/thread-view";
import { useThreadLease, useThreadSelector } from "@/data/use-thread";
import { useCloudBilling } from "@/machines/cloud-billing";
import { connectAgentsOn } from "@/machines/cloud-setup";
import { copyingLine, hoursLine, type Night, nightPhase, type NightStep, type NightThread, staysBecause, usesSimulator, workingThreads } from "./night";
import "./night.css";
import { NightList, NightRow } from "./night-rows";
import { useNightSteps } from "./night-steps";
import { closeNightWindow, sendAgain, startNight, useNight, watchMacClosed } from "./night-store";

/*
 * "Continue in the cloud" (Cloud-night-*.dc.html): which working threads go, how far each is, and
 * when the Mac can be closed. The window can be closed meanwhile: the sidebar's card has it then.
 */

const COPY = NIGHT_COPY;

/** Mounted once by the app, in this Mac's own window. */
export function NightWindowHost() {
  const { window: at, night } = useNight();
  useEffect(watchMacClosed, []);
  const steps = useNightSteps(night, useMoves()).map((r) => r.step);
  const phase = night === null ? null : nightPhase(steps);
  const stayed = steps.filter((s) => s.kind !== "there").length;
  // Closed meanwhile: said once it is over.
  const was = useRef(phase);
  useEffect(() => {
    if (was.current === "moving" && phase !== "moving" && phase !== null && at === "closed") pushNoticeToast(phase === "done" ? COPY.done.title : stayedTitle(stayed), phase === "done" ? "done" : "alert");
    was.current = phase;
  }, [phase, at, stayed]);
  return (
    <Dialog open={at !== "closed"} onOpenChange={(o) => (o ? undefined : closeNightWindow())}>
      {at === "choose" ? <Choose /> : at === "progress" && night !== null ? <Moving night={night} /> : null}
    </Dialog>
  );
}

const stayedTitle = (n: number): string => (n === 1 ? COPY.stayed.one : fill(COPY.stayed.many, { n: String(n) }));

function Frame({ step, title, note, foot, children }: { readonly step: string; readonly title: string; readonly note: string; readonly foot: ReactNode; readonly children: ReactNode }) {
  return (
    <DialogContent data-testid="night-window" data-step={step} className="gap-0 rounded-bubble border-sidebar-line bg-bg p-0 sm:max-w-150">
      <div className="flex min-w-0 flex-col px-6 pt-5.5 pb-6">
        <DialogTitle className="pr-8 text-ui-headline font-bold tracking-tight text-text">{title}</DialogTitle>
        <DialogDescription className="mt-1 text-ui-base text-text-muted">{note}</DialogDescription>
        <div className="mt-5 flex flex-col gap-3">{children}</div>
      </div>
      <div className="flex items-center gap-2 border-t border-sidebar-line px-5 py-3.5">{foot}</div>
    </DialogContent>
  );
}

/** What the thread does now, and whether it needs this Mac's simulator. */
function useDoing(threadId: string): { readonly line: string; readonly simulator: boolean } {
  useThreadLease(threadId);
  const line = useThreadSelector(threadId, (v: ThreadView) => activityLabel(v.turns.at(-1)?.parts ?? []));
  const simulator = useThreadSelector(threadId, (v: ThreadView) => usesSimulator(v.turns.at(-1)?.parts ?? []));
  return { line, simulator };
}

function Choose() {
  const projects = useWorkspace()?.projects ?? [];
  const agents = useAgents();
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const [home, setHome] = useState(true);
  const machines = useMachines(true);
  const host = machines?.find((m) => m.kind === "cloud" && blockedBy(m) === null) ?? null;
  const billing = useCloudBilling();
  const hoursLeft = billing?.packages.find((p) => p.active && p.hostId === host?.id)?.hoursLeft ?? null;
  const threads = workingThreads(projects);
  const label = (t: Thread) => agents.find((a) => a.id === t.agent)?.label ?? t.agent;
  const going = threads.filter((t) => staysBecause(t, label(t)) === null && !pinned.has(t.id) && !left.has(t.id));
  const set = (of: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> => new Set(on ? [...of, id] : [...of].filter((x) => x !== id));
  const copy = COPY.choose;
  return (
    <Frame
      step="choose"
      title={copy.title}
      note={copy.note}
      foot={
        <>
          <span className="min-w-0 flex-1 text-ui-sm text-text-muted">{hoursLeft === null || going.length === 0 ? null : hoursLine(hoursLeft)}</span>
          <Button type="button" variant="secondary" onClick={closeNightWindow}>
            {copy.cancel}
          </Button>
          <Button type="button" data-testid="night-move" disabled={going.length === 0 || host === null} onClick={() => host !== null && startNight({ threads: going, hostId: host.id, home, hoursLeft })}>
            {going.length === 1 ? copy.moveOne : fill(copy.move, { n: String(going.length) })}
          </Button>
        </>
      }
    >
      {threads.length === 0 ? (
        <p className="py-4 text-center text-ui-base text-text-muted">{copy.none}</p>
      ) : (
        <NightList>
          {threads.map((t) => (
            <ChooseRow
              key={t.id}
              thread={t}
              stays={staysBecause(t, label(t))}
              picked={!left.has(t.id)}
              onPick={(on) => setLeft(set(left, t.id, !on))}
              onSimulator={(uses) => (uses === pinned.has(t.id) ? undefined : setPinned(set(pinned, t.id, uses)))}
            />
          ))}
        </NightList>
      )}
      <label className="flex items-center gap-3 rounded-card border border-sidebar-line px-4 py-3 text-ui-base">
        <span className="flex size-7.5 shrink-0 items-center justify-center text-text-muted">
          <Icon name="computer" size="md" aria-hidden="true" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-semibold text-text">{copy.home}</span>
          <span className="text-ui-sm text-text-muted">{copy.homeNote}</span>
        </span>
        <Switch data-testid="night-home" aria-label={copy.home} checked={home} onCheckedChange={setHome} />
      </label>
    </Frame>
  );
}

function ChooseRow({ thread, stays, picked, onPick, onSimulator }: { readonly thread: Thread; readonly stays: string | null; readonly picked: boolean; readonly onPick: (on: boolean) => void; readonly onSimulator: (uses: boolean) => void }) {
  const { line, simulator } = useDoing(thread.id);
  // Told to the list, which counts who goes.
  const told = useRef(onSimulator);
  told.current = onSimulator;
  useEffect(() => told.current(simulator), [simulator]);
  const why = stays ?? (simulator ? COPY.choose.simulator : null);
  return (
    <NightRow thread={{ threadId: thread.id, title: thread.title, agent: thread.agent }} line={why ?? line} quiet={why !== null} state={why === null ? "goes" : "stays"}>
      {why === null ? (
        <CheckBox data-testid="night-pick" aria-label={fill(COPY.choose.include, { title: thread.title })} checked={picked} onChange={(e) => onPick(e.currentTarget.checked)} />
      ) : (
        <span className="shrink-0 text-ui-sm text-text-muted">{COPY.choose.stays}</span>
      )}
    </NightRow>
  );
}

function Moving({ night }: { readonly night: Night }) {
  const rows = useNightSteps(night, useMoves());
  const phase = nightPhase(rows.map((r) => r.step));
  const n = rows.length;
  const there = rows.filter((r) => r.step.kind === "there").length;
  const stayed = n - there;
  const count = { n: String(n) };
  const list = (
    <NightList>
      {rows.map((r) => (
        <MovingRow key={r.thread.threadId} night={night} {...r} />
      ))}
    </NightList>
  );
  const done = (
    <Button type="button" data-testid="night-done" onClick={closeNightWindow}>
      {COPY.done.action}
    </Button>
  );
  if (phase === "moving") {
    const cancel = () => {
      for (const { move } of rows) if (move !== undefined && isLiveMove(move)) void call((c) => c.CancelThreadMove({ moveId: move.moveId }));
    };
    return (
      <Frame
        step="moving"
        title={n === 1 ? COPY.moving.titleOne : fill(COPY.moving.title, count)}
        note={COPY.moving.note}
        foot={
          <Button type="button" variant="secondary" data-testid="night-cancel" className="ml-auto" onClick={cancel}>
            {COPY.moving.cancel}
          </Button>
        }
      >
        {list}
      </Frame>
    );
  }
  if (phase === "done")
    return (
      <Frame step="done" title={COPY.done.title} note={n === 1 ? COPY.done.noteOne : fill(COPY.done.note, count)} foot={<span className="ml-auto">{done}</span>}>
        <NightScene n={n} />
      </Frame>
    );
  const s = COPY.stayed;
  return (
    <Frame
      step="stayed"
      title={stayedTitle(stayed)}
      note={there === 0 ? s.none : there === 1 ? s.other : fill(s.others, { n: String(there) })}
      foot={
        <>
          <span className="min-w-0 flex-1 text-ui-sm text-text-muted">{stayed === 1 ? s.warnOne : s.warnMany}</span>
          {done}
        </>
      }
    >
      {list}
    </Frame>
  );
}

function MovingRow({ night, thread, step }: { readonly night: Night; readonly thread: NightThread; readonly step: NightStep }) {
  const agents = useAgents();
  const branch = useThreadMeta(thread.threadId)?.worktree !== undefined;
  const diff = useDiffSummary(thread.threadId, thread.projectId, branch).summary;
  const files = diff?.state === "ok" ? diff.totals.files : null;
  const line =
    step.kind === "there"
      ? COPY.moving.there
      : step.kind === "copy"
        ? copyingLine(branch, files)
        : step.kind === "connect"
          ? fill(COPY.moving.agent, { agent: agents.find((a) => a.id === thread.agent)?.label ?? thread.agent })
          : step.text;
  const agent = isSignInAgent(thread.agent) ? thread.agent : undefined;
  return (
    <NightRow thread={thread} line={line} percent={step.kind === "copy" ? step.percent : null} state={step.kind}>
      {step.kind === "there" ? (
        <Icon name="success" weight="fill" size="lg" aria-hidden="true" />
      ) : step.kind === "wait" ? (
        <span aria-hidden="true" className="cloud-spin" />
      ) : step.kind === "connect" ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="night-connect"
          onClick={() => {
            closeNightWindow();
            connectAgentsOn(night.hostId, { project: null, text: "", start: () => sendAgain(thread.threadId), ...(agent === undefined ? {} : { agent }) });
          }}
        >
          {COPY.moving.connect}
        </Button>
      ) : (
        <Button type="button" variant="secondary" size="sm" data-testid="night-again" onClick={() => sendAgain(thread.threadId)}>
          {COPY.stayed.again}
        </Button>
      )}
    </NightRow>
  );
}

/** This Mac hands its work to the cloud. */
function NightScene({ n }: { readonly n: number }) {
  return (
    <div role="img" aria-label={COPY.done.picture} className="night-scene flex h-34.5 items-center justify-center gap-4.5 rounded-card border border-sidebar-line text-ui-sm">
      <span className="flex w-27.5 flex-col items-center gap-2 text-text-muted">
        <Icon name="computer" size="lg" />
        {COPY.done.here}
      </span>
      <span className="night-line relative h-px w-37.5 bg-text/20">
        <i />
        <i />
        <i />
      </span>
      <span className="flex w-27.5 flex-col items-center gap-2 text-text">
        <Icon name="cloud" size="lg" />
        {n === 1 ? COPY.done.agentsOne : fill(COPY.done.agents, { n: String(n) })}
      </span>
    </div>
  );
}
