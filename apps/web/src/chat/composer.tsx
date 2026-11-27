import type { AgentInfo, PermissionMode } from "@aftermath/contracts";
import { useState } from "react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { interrupt, send, setMode, startThread, takeUnsent } from "@/data/store";
import { MODE_LABEL } from "./chat-header";

export interface DraftValues {
  agent: AgentInfo["id"];
  model: string;
  mode: PermissionMode;
}

export type ComposerTarget =
  | { kind: "draft"; projectId: string | null; draft: DraftValues; onDraft: (d: DraftValues) => void }
  | {
      kind: "thread";
      threadId: string;
      agent: AgentInfo["id"];
      model: string;
      mode: PermissionMode;
      running: boolean;
    };

const SCRIPTED_LABEL = "Scripted";
const PLACEHOLDER = "Ask Aftermath to build something…";
const nextMode = (m: PermissionMode): PermissionMode => (m === "auto" ? "ask" : "auto");

export function Composer({ agents, target }: { agents: AgentInfo[]; target: ComposerTarget }) {
  // A first message that failed to send after its thread was created comes back here.
  const [text, setText] = useState(() => (target.kind === "thread" ? takeUnsent(target.threadId) : null) ?? "");
  const isDraft = target.kind === "draft";
  const running = target.kind === "thread" && target.running;
  const values = isDraft ? target.draft : target;
  const agent = agents.find((a) => a.id === values.agent);
  const noProject = isDraft && target.projectId === null;

  const restore = (body: string) => setText((t) => (t === "" ? body : t));

  const submit = async () => {
    const body = text.trim();
    if (body === "" || running || noProject) return;
    setText("");
    if (target.kind === "draft") {
      if (target.projectId === null) return;
      // A non-null id does not mean the message was sent: a failed first send
      // still creates the thread, and the store reports it through `error`.
      const result = await startThread({
        projectId: target.projectId,
        agent: target.draft.agent,
        model: target.draft.model,
        permissionMode: target.draft.mode,
        text: body,
      });
      // If the thread exists, the text is restored by the thread's composer instead.
      if (result.status === "failed") restore(body);
    } else if (!(await send(target.threadId, body))) {
      restore(body);
    }
  };

  const toggleMode = () => {
    if (target.kind === "draft") target.onDraft({ ...target.draft, mode: nextMode(target.draft.mode) });
    else void setMode(target.threadId, nextMode(target.mode));
  };

  return (
    <div className="w-full max-w-[768px] px-6 pb-6">
      <div data-testid="composer">
        <PromptInput
          onSubmit={() => void submit()}
          className="rounded-2xl border border-border bg-surface shadow-none [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
        >
          <PromptInputBody>
            <PromptInputTextarea
              data-testid="composer-input"
              placeholder={PLACEHOLDER}
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                // Enter must never start a second turn while one runs.
                if (running && e.key === "Enter" && !e.shiftKey) e.preventDefault();
              }}
            />
          </PromptInputBody>
          <PromptInputFooter>
            <PromptInputTools>
              <Select
                value={values.agent}
                disabled={!isDraft}
                onValueChange={(v) =>
                  target.kind === "draft" &&
                  target.onDraft({
                    ...target.draft,
                    agent: v as AgentInfo["id"],
                    model: agents.find((a) => a.id === v)?.models[0]?.id ?? target.draft.model,
                  })
                }
              >
                <SelectTrigger data-testid="agent-picker" size="sm" disabled={!isDraft}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {agents.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {agent?.scripted === true ? (
                // A fixture-replay build (E2E switch): never mistakable for real Claude.
                <Badge data-testid="agent-scripted-badge" variant="outline" className="rounded-full">
                  {SCRIPTED_LABEL}
                </Badge>
              ) : null}
              <Select
                value={values.model}
                disabled={!isDraft}
                onValueChange={(v) => target.kind === "draft" && target.onDraft({ ...target.draft, model: v })}
              >
                <SelectTrigger data-testid="model-picker" size="sm" disabled={!isDraft}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(agent?.models ?? []).map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.label}
                    </SelectItem>
                  ))}
                  {agent?.models.some((m) => m.id === values.model) ? null : (
                    <SelectItem value={values.model}>{values.model}</SelectItem>
                  )}
                </SelectContent>
              </Select>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="permission-toggle"
                onClick={toggleMode}
              >
                {MODE_LABEL[values.mode]}
              </Button>
            </PromptInputTools>
            {running ? (
              <Button
                type="button"
                size="icon"
                data-testid="composer-stop"
                aria-label="Stop"
                className="rounded-full bg-accent text-accent-foreground"
                onClick={() => target.kind === "thread" && void interrupt(target.threadId)}
              >
                <span className="size-3 rounded-[2px] bg-current" />
              </Button>
            ) : (
              <PromptInputSubmit
                data-testid="composer-send"
                disabled={text.trim() === "" || noProject}
                className="rounded-full bg-accent text-accent-foreground"
              />
            )}
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
}
