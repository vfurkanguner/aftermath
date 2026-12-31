import { useEffect, useRef, useState } from "react";
import { ProjectMenu } from "@/chat/project-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { BotAvatar } from "./bot-avatar";
import { useMakeBot } from "./make-bot";

/*
 * A new bot on its way: this turns into its conversation, where it says hello and asks for the rest.
 * It stays only while no project is chosen, or when the bot could not be made.
 */
export function NewBot({ projectId, onProject, onCreated }: { readonly projectId: string | null; readonly onProject: (projectId: string | null) => void; readonly onCreated: (threadId: string, projectId: string) => void }) {
  const make = useMakeBot();
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const go = (): void => {
    if (projectId === null || make === null || busy.current) return;
    busy.current = true;
    setError(null);
    void make(projectId).then((r) => {
      busy.current = false;
      if (r.ok) onCreated(r.value.threadId, r.value.projectId);
      else setError(r.why);
    });
  };
  const goNow = useRef(go);
  goNow.current = go;
  const can = make !== null;
  useEffect(() => {
    if (can) goNow.current();
  }, [can, projectId]);
  if (projectId !== null && error === null) return <div data-testid="new-bot" className="flex-1" />;
  return (
    <div data-testid="new-bot" className="mx-auto flex min-h-0 w-full max-w-190 flex-1 flex-col items-start gap-4 px-6 py-7">
      <BotAvatar look={{ shape: "bowls", hue: 162 }} grey className="size-11" />
      <p className="m-0 text-ui-lg text-text">{error === null ? "Hi! I am your new bot. Which project will I work in?" : "I could not be made."}</p>
      {error === null ? null : (
        <p role="alert" data-testid="new-bot-error" className="m-0 text-ui-base text-danger-text">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        {error === null ? null : (
          <Button type="button" variant="primary" size="row" className="px-3" onClick={go}>
            Try again
          </Button>
        )}
        <ProjectMenu projectId={projectId} onChange={onProject}>
          <Button type="button" variant="chip" size="row" data-testid="new-bot-project">
            <Icon name="folder" size="sm" aria-hidden="true" />
            Choose a project
            <Icon name="chevronDown" size="auto" className="size-3" aria-hidden="true" />
          </Button>
        </ProjectMenu>
      </div>
    </div>
  );
}
