import { type Artifact, DEFAULT_MODEL_ID, designBuildPrompt, type DesignTweak, type GrantedScreen, isGeneralProject, newChatMode } from "@aftermath/contracts";
import { useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { useAppSettings } from "@/data/accounts";
import { createCard } from "@/data/board";
import { newChatAgentOf, send, startThread, useAgents, useNewChatAgent, useProject, useThreadMeta } from "@/data/store";
import { type ActiveChat, openBoard, openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { ScreenPicture } from "./preview";

/*
 * Build: the picked screens of a design become work for an agent: a new thread in its own worktree,
 * a card on the board, or the thread the design belongs to (which
 * may not be the one in front, so it is named). Each is told which screens at which version, and
 * reads them itself (`designBuildPrompt`).
 */

type Where = "worktree" | "card" | "thread";
const PLACES: ReadonlyArray<{ readonly where: Where; readonly icon: IconName; readonly title: string; readonly description: string }> = [
  { where: "worktree", icon: "branch", title: "New thread in a worktree", description: "Starts now, on its own branch" },
  { where: "card", icon: "board", title: "Card on the board", description: "Goes through your columns, tests and review" },
  { where: "thread", icon: "chatCircle", title: "This thread", description: "The design's own thread, in the files it works in" },
];
const PICTURE_WIDTH = 132;
const PICTURE_HEIGHT = 150;

export function BuildDialog({ chat, artifact, screens, tweaks, onClose }: { chat: ActiveChat; artifact: Artifact; screens: readonly GrantedScreen[]; tweaks: readonly DesignTweak[]; onClose: () => void }) {
  const drawn = screens.filter((s) => s.rev !== null);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const project = useProject(artifact.projectId);
  const inRepo = project !== undefined && !isGeneralProject(project);
  const thread = useThreadMeta(chat.projectId === artifact.projectId ? chat.threadId : null);
  const places = PLACES.filter((p) => (p.where === "thread" ? thread !== undefined : inRepo));
  const [picked, setPicked] = useState<Where | null>(null);
  const where = picked ?? places[0]?.where;
  const agents = useAgents();
  const preferred = useNewChatAgent();
  const mode = newChatMode(useAppSettings()?.sandbox);
  const [agentId, setAgentId] = useState<string | null>(null);
  // The thread at hand goes on with its own agent.
  const agent = where === "thread" ? agents.find((a) => a.id === thread?.agent) : (agents.find((a) => a.id === agentId) ?? newChatAgentOf(agents, preferred));
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const chosen = drawn.filter((s) => !left.has(s.id));

  const start = async (): Promise<void> => {
    if (where === undefined || agent === undefined || chosen.length === 0 || state.busy) return;
    setState({ busy: true, error: null });
    const text = designBuildPrompt({ id: artifact.id, title: artifact.title, version: artifact.version, screens: chosen, tweaks });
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
  const toggle = (id: string): void =>
    setLeft((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="build-dialog" className="flex max-h-9/10 flex-col gap-5 overflow-y-auto sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="truncate pr-8 leading-normal">Build {artifact.title}</DialogTitle>
          <DialogDescription className="sr-only">Pick the screens to build, where, and with which agent.</DialogDescription>
        </DialogHeader>
        <div role="group" aria-label="Screens" className="-mx-1 flex shrink-0 gap-4 overflow-x-auto px-1 py-1">
          {drawn.map((s) => {
            const on = !left.has(s.id);
            return (
              <button key={s.id} type="button" role="checkbox" aria-checked={on} aria-label={s.name} data-testid="build-screen" data-screen={s.id} onClick={() => toggle(s.id)} className="group flex shrink-0 flex-col gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className={cn("relative block overflow-hidden rounded-lg border-2", on ? "border-text" : "border-border opacity-50")} style={{ width: PICTURE_WIDTH, height: PICTURE_HEIGHT }}>
                  <ScreenPicture screen={s} tweaks={tweaks} scale={PICTURE_WIDTH / s.width} />
                  {on ? (
                    <span className="absolute top-2 right-2 flex size-5 items-center justify-center rounded-full bg-neutral-900 text-white">
                      <Icon name="check" size="sm" aria-hidden />
                    </span>
                  ) : null}
                </span>
                <span className="truncate text-ui-base text-text" style={{ maxWidth: PICTURE_WIDTH }}>
                  {s.name}
                </span>
              </button>
            );
          })}
        </div>
        <div role="radiogroup" aria-label="Where to build it" className="flex flex-col gap-2">
          {places.map((p) => (
            <button
              key={p.where}
              type="button"
              role="radio"
              aria-checked={where === p.where}
              data-testid={`build-${p.where}`}
              onClick={() => setPicked(p.where)}
              className={cn("flex items-center gap-3 rounded-lg border px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring", where === p.where ? "border-text-muted bg-surface-2" : "border-border hover:bg-surface-2/50")}
            >
              <Icon name={p.icon} className="text-text-muted" aria-hidden />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-ui-base text-text">{p.where === "thread" && thread !== undefined ? thread.title : p.title}</span>
                <span className="text-ui-sm text-text-muted">{p.description}</span>
              </span>
              {where === p.where ? <Icon name="check" aria-hidden /> : null}
            </button>
          ))}
        </div>
        {state.error === null ? null : (
          <p role="alert" className="text-ui-sm text-status-danger">
            {state.error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" data-testid="build-agent" disabled={where === "thread"} className="mr-auto">
                {agent === undefined ? "No agent" : (
                  <>
                    <AgentLogoMark agent={agent.id} size="sm" />
                    {agent.label}
                  </>
                )}
                <Icon name="chevronDown" size="sm" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              <DropdownMenuRadioGroup value={agent?.id ?? ""} onValueChange={setAgentId}>
                {agents.map((a) => (
                  <DropdownMenuRadioItem key={a.id} value={a.id} icon={<AgentLogoMark agent={a.id} size="md" />}>
                    {a.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" size="sm" data-testid="build-start" disabled={state.busy || chosen.length === 0 || where === undefined || agent === undefined} onClick={() => void start()}>
            {where === "card" ? "Add card" : "Start building"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
