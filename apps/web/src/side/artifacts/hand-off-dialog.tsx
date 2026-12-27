import { type AgentInfo, type Artifact, DEFAULT_MODEL_ID, designBuildPrompt, type DesignTweak, type GrantedScreen, isGeneralProject, newChatMode } from "@aftermath/contracts";
import { useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { useAppSettings } from "@/data/accounts";
import { createCard } from "@/data/board";
import { send, startThread, useAgents, useProject, useThreadMeta } from "@/data/store";
import { type ActiveChat, openBoard, openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { ScreenPicker, usePickedScreens } from "./screen-picker";

/*
 * Hand off: the picked screens of a design become work for an agent: a new thread in its own
 * worktree, a card on the board, or the thread at hand (which goes on with its own agent). Each is
 * told which screens at which version, and reads them itself (`designBuildPrompt`).
 */

type Where = "worktree" | "thread" | "card";
const PLACES: ReadonlyArray<{ readonly where: Where; readonly icon: IconName; readonly title: string }> = [
  { where: "worktree", icon: "branch", title: "New thread" },
  { where: "thread", icon: "chatCircle", title: "This thread" },
  { where: "card", icon: "board", title: "Board card" },
];
const NOTE_MAX = 4000;

export interface HandOff {
  /** Whom it can go to. */
  readonly agents: readonly AgentInfo[];
  readonly places: typeof PLACES;
  readonly thread: ReturnType<typeof useThreadMeta>;
}
/** Where a design can go from this chat, and to whom: outside a repository only to the thread at hand. */
export const useHandOff = (chat: ActiveChat, projectId: string | undefined): HandOff => {
  const project = useProject(projectId ?? null);
  const thread = useThreadMeta(chat.projectId === projectId ? chat.threadId : null);
  const all = useAgents();
  const inRepo = project !== undefined && !isGeneralProject(project);
  return {
    thread,
    agents: inRepo ? all : all.filter((a) => a.id === thread?.agent),
    places: PLACES.filter((p) => (p.where === "thread" ? thread !== undefined : inRepo)),
  };
};

export function HandOffDialog({ to, agentId, artifact, screens, tweaks, onClose }: { to: HandOff; agentId: string; artifact: Artifact; screens: readonly GrantedScreen[]; tweaks: readonly DesignTweak[]; onClose: () => void }) {
  const { agents, places, thread } = to;
  const picked = usePickedScreens(screens);
  const [where, setWhere] = useState<Where | undefined>(places[0]?.where);
  const [asked, setAsked] = useState(agentId);
  const [note, setNote] = useState("");
  const mode = newChatMode(useAppSettings()?.sandbox);
  const agent = agents.find((a) => a.id === (where === "thread" ? thread?.agent : asked));
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });

  const start = async (): Promise<void> => {
    if (where === undefined || agent === undefined || picked.chosen.length === 0 || state.busy) return;
    setState({ busy: true, error: null });
    const text = designBuildPrompt({ id: artifact.id, title: artifact.title, version: artifact.version, screens: picked.chosen, tweaks, note });
    const model = agent.models[0]?.id ?? DEFAULT_MODEL_ID;
    let error: string | null = null;
    if (where === "worktree") {
      const r = await startThread({ projectId: artifact.projectId, agent: agent.id, model, permissionMode: mode, text, worktree: true });
      if (r.status === "created") openThread(r.threadId, r.projectId);
      else error = "Couldn't start the thread.";
    } else if (where === "card") {
      const r = await createCard(artifact.projectId, "todo", `Build ${artifact.title}`, undefined, { description: text, agent: { id: agent.id, model } });
      if (r.ok) openBoard(artifact.projectId);
      else error = r.error;
    } else if (thread !== undefined && (await send(thread.id, text))) openThread(thread.id, thread.projectId);
    else error = "Couldn't send it to this thread.";
    if (error === null) onClose();
    else setState({ busy: false, error });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="hand-off-dialog" className="flex max-h-9/10 flex-col gap-4 overflow-y-auto sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="truncate pr-8 leading-normal">Hand off {artifact.title}</DialogTitle>
          <DialogDescription className="sr-only">Pick the agent, the screens and where it works.</DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Agent" className="grid grid-cols-4 gap-2">
          {agents.map((a) => {
            const on = a.id === agent?.id;
            return (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={on}
                data-testid={`hand-off-to-${a.id}`}
                // The thread at hand goes on with its own agent.
                disabled={where === "thread" && !on}
                onClick={() => setAsked(a.id)}
                className={cn("flex h-16 min-w-0 flex-col items-center justify-center gap-1.5 rounded-lg border px-2 text-ui-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40", on ? "border-text bg-s3-fill text-text" : "border-border text-text-muted hover:bg-s3-fill")}
              >
                <AgentLogoMark agent={a.id} />
                <span className="max-w-full truncate">{a.label}</span>
              </button>
            );
          })}
        </div>
        <ScreenPicker screens={screens} tweaks={tweaks} picked={picked} />
        <SegmentedControl aria-label="Where it works" value={where ?? ""} onValueChange={(next) => setWhere(next as Where)} className="w-full shrink-0">
          {places.map((p) => (
            <SegmentedControlItem key={p.where} value={p.where} data-testid={`hand-off-${p.where}`}>
              <Icon name={p.icon} aria-hidden />
              {p.title}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <Textarea aria-label="Note for the agent" placeholder="Add a note" data-testid="hand-off-note" value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} className="max-h-40 min-h-14 shrink-0 resize-none" />
        {state.error === null ? null : (
          <p role="alert" className="text-ui-sm text-status-danger">
            {state.error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <span data-testid="hand-off-place" className="mr-auto min-w-0 truncate text-ui-sm text-text-muted">
            {where === "worktree" ? "On its own branch" : where === "card" ? "Goes through your columns" : (thread?.title ?? "")}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" size="sm" data-testid="hand-off-start" disabled={state.busy || picked.chosen.length === 0 || agent === undefined} onClick={() => void start()}>
            {agent === undefined ? null : <AgentLogoMark agent={agent.id} size="sm" />}
            {where === "card" ? "Add card" : `Hand off to ${agent?.label ?? "an agent"}`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
