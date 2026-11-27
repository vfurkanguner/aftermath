import type { AgentInfo, PermissionMode } from "@aftermath/contracts";
import { PaperclipIcon } from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputHeader,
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
import {
  interrupt,
  send,
  setMode,
  startThread,
  takeSendRejection,
  takeUnsent,
  takeUnsentAttachments,
} from "@/data/store";
import { AttachmentTray } from "./attachment-tray";
import { discardKeptTray, useAttachmentTray, type RestoredAttachments } from "./attachments";
import { MODE_LABEL } from "./chat-header";

export interface DraftValues {
  agent: AgentInfo["id"];
  model: string;
  mode: PermissionMode;
}

export type ComposerTarget =
  | {
      kind: "draft";
      projectId: string | null;
      draft: DraftValues;
      onDraft: (d: DraftValues) => void;
      /** The thread exists (its first send may still run): claims it for this panel. */
      onThreadStarted: (threadId: string) => void;
      /** The first send created a thread: the panel turns into that thread in place. */
      onThreadCreated: (threadId: string) => void;
    }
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
const ATTACH_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm";
const nextMode = (m: PermissionMode): PermissionMode => (m === "auto" ? "ask" : "auto");
/** The `DataTransfer` type of a drag that carries files (a dock tab's drag does not). */
const FILES_DRAG_TYPE = "Files";

/**
 * Unsent composer text per open panel, keyed by thread id or draft (panel) id, so a remounted
 * composer gets it back. In memory only; `discardComposerState` drops it when the panel closes.
 */
const keptText = new Map<string, string>();

/** Forgets a closed panel's unsent text and discards its attachment tray. */
export const discardComposerState = (keepKey: string): void => {
  keptText.delete(keepKey);
  discardKeptTray(keepKey);
};

export function Composer({
  agents,
  target,
  keepKey,
}: {
  agents: AgentInfo[];
  target: ComposerTarget;
  /** The thread id, or the draft panel's id: what this composer's unsent state is kept under. */
  keepKey: string;
}) {
  // A first message that failed to send after its thread was created comes back here.
  const [initial] = useState(() => {
    const threadId = target.kind === "thread" ? target.threadId : null;
    const restored: RestoredAttachments | undefined =
      threadId === null
        ? undefined
        : { ids: takeUnsentAttachments(threadId), rejection: takeSendRejection(threadId) };
    const unsentText = threadId === null ? null : takeUnsent(threadId);
    return { text: unsentText ?? keptText.get(keepKey) ?? "", restored };
  });
  const [text, setText] = useState(initial.text);
  const tray = useAttachmentTray(initial.restored, keepKey);
  useEffect(() => {
    if (text === "") keptText.delete(keepKey);
    else keptText.set(keepKey, text);
  }, [keepKey, text]);
  const fileInput = useRef<HTMLInputElement>(null);
  const isDraft = target.kind === "draft";
  const running = target.kind === "thread" && target.running;
  const values = isDraft ? target.draft : target;
  const agent = agents.find((a) => a.id === values.agent);
  const noProject = isDraft && target.projectId === null;

  const restore = (body: string) => setText((t) => (t === "" ? body : t));

  // Captured before PromptInput's own form-level drop listener, which must never see a file.
  const composerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = composerRef.current;
    if (el === null) return;
    const onNativeDrop = (e: globalThis.DragEvent) => {
      // Only a file drop is the composer's; any other drop (a dock tab) passes through.
      if (!(e.dataTransfer?.types ?? []).includes(FILES_DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      tray.add([...(e.dataTransfer?.files ?? [])]);
    };
    el.addEventListener("drop", onNativeDrop, true);
    return () => el.removeEventListener("drop", onNativeDrop, true);
  }, [tray.add]);

  const onPaste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.items].flatMap((i) => (i.kind === "file" ? [i.getAsFile()] : []));
    const picked = files.filter((f): f is File => f !== null);
    if (picked.length === 0) return;
    e.preventDefault();
    tray.add(picked);
  };

  const submit = async () => {
    const body = text.trim();
    if ((body === "" && tray.readyIds.length === 0) || tray.blocking || running || noProject) return;
    const attachmentIds = tray.readyIds;
    const held = tray.hold();
    setText("");
    // On a failed send the held items return to the tray, the refused one marked.
    const failed = (threadId: string | null) =>
      tray.restore(held, threadId === null ? null : takeSendRejection(threadId));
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
        attachmentIds,
        onCreated: target.onThreadStarted,
      });
      // If the thread exists, the text and attachments are restored by the thread's composer instead.
      if (result.status === "failed") {
        restore(body);
        failed(null);
      } else {
        tray.release(held);
        target.onThreadCreated(result.threadId);
      }
    } else if (await send(target.threadId, body, attachmentIds)) {
      tray.release(held);
    } else {
      restore(body);
      failed(target.threadId);
    }
  };

  const toggleMode = () => {
    if (target.kind === "draft") target.onDraft({ ...target.draft, mode: nextMode(target.draft.mode) });
    else void setMode(target.threadId, nextMode(target.mode));
  };

  return (
    <div className="w-full max-w-[768px] px-6 pb-6">
      <div
        ref={composerRef}
        data-testid="composer"
        onDragOver={(e) => e.preventDefault()}
      >
        <PromptInput
          maxFiles={0}
          onSubmit={() => void submit()}
          className="rounded-2xl border border-border bg-surface shadow-none [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
        >
          {tray.items.length > 0 || tray.trayError !== null ? (
            <PromptInputHeader className="p-0">
              <AttachmentTray tray={tray} />
            </PromptInputHeader>
          ) : null}
          <PromptInputBody>
            <PromptInputTextarea
              data-testid="composer-input"
              placeholder={PLACEHOLDER}
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                // Enter must never start a second turn while one runs.
                if (running && e.key === "Enter" && !e.shiftKey) e.preventDefault();
              }}
            />
          </PromptInputBody>
          <PromptInputFooter>
            <PromptInputTools>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                data-testid="attach-input"
                accept={ATTACH_ACCEPT}
                onChange={(e) => {
                  tray.add([...(e.currentTarget.files ?? [])]);
                  // The same file picked again must fire change again.
                  e.currentTarget.value = "";
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="attach-button"
                aria-label="Attach images or videos"
                onClick={() => fileInput.current?.click()}
              >
                <PaperclipIcon className="size-4" />
              </Button>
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
                disabled={(text.trim() === "" && tray.readyIds.length === 0) || tray.blocking || noProject}
                className="rounded-full bg-accent text-accent-foreground"
              />
            )}
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
}
