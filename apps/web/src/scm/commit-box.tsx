import { type KeyboardEvent, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Initial } from "./git-ui";
import { joinMessage, messageParts } from "./git-view";

/** The commit box under the files: who commits, the summary with "Write the message" in it, the description, and the button that says what goes where. */
export function CommitBox({
  message,
  staged,
  branch,
  author,
  blocked,
  hooksOff,
  readOnly,
  busy,
  drafting,
  onMessage,
  onKey,
  onDraft,
  onCommit,
}: {
  readonly message: string;
  readonly staged: number;
  readonly branch: string | null;
  /** The name git commits as ("" when none is set). */
  readonly author: string;
  readonly blocked: boolean;
  readonly hooksOff: boolean;
  readonly readOnly: boolean;
  readonly busy: string | null;
  readonly drafting: boolean;
  readonly onMessage: (m: string) => void;
  readonly onKey: (e: KeyboardEvent<HTMLElement>) => void;
  readonly onDraft: () => void;
  readonly onCommit: () => void;
}) {
  const { summary, body } = messageParts(message);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const files = staged === 0 ? "Commit" : `Commit ${staged} ${staged === 1 ? "file" : "files"}`;
  return (
    <div data-testid="scm-commit-card" className="flex shrink-0 flex-col gap-2 border-t border-sidebar-line p-3">
      <div className="flex items-center gap-2">
        {author === "" ? null : <Initial name={author} size="md" title={`Commits as ${author}`} />}
        <div className="relative flex h-8.5 min-w-0 flex-1 items-center">
          <input
            data-testid="scm-message"
            aria-label="Commit summary"
            placeholder="Summary"
            value={summary}
            disabled={blocked}
            onChange={(e) => onMessage(joinMessage(e.target.value.replace(/\n/g, " "), body))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                bodyRef.current?.focus();
                return;
              }
              onKey(e);
            }}
            className="h-full w-full min-w-0 rounded-lg bg-transparent pr-9 pl-2.5 text-ui-base text-text shadow-outline outline-none placeholder:text-s3-muted focus:ring-2 focus:ring-ring/60"
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="quiet"
                size="icon-xs"
                data-testid="scm-draft"
                aria-label={drafting ? "Writing the message…" : "Write the message"}
                disabled={blocked || staged === 0 || drafting || busy !== null}
                onClick={onDraft}
                className="absolute right-1 size-6.5 text-s3-muted"
              >
                {drafting ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{staged === 0 ? "Pick some files first" : "Write the message"}</TooltipContent>
          </Tooltip>
        </div>
      </div>
      <Textarea
        ref={bodyRef}
        data-testid="scm-message-body"
        aria-label="Commit description"
        placeholder="Description"
        value={body}
        disabled={blocked}
        onChange={(e) => onMessage(joinMessage(summary, e.target.value))}
        onKeyDown={onKey}
        rows={3}
        className="field-sizing-fixed h-19 min-h-19 resize-none rounded-lg border-0 bg-transparent px-2.5 py-2 text-ui-base shadow-hairline placeholder:text-s3-muted dark:bg-transparent"
      />
      {hooksOff ? <span className="text-ui-sm text-s3-muted">Git hooks don't run in card worktrees.</span> : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" data-testid="scm-commit" className="h-8.5 w-full rounded-lg text-ui-base font-medium" disabled={readOnly || staged === 0 || summary.trim() === ""} onClick={onCommit}>
            {busy === "commit" ? <Spinner className="size-icon-sm" /> : null}
            <span className="min-w-0 truncate">
              {busy === "commit" ? (
                "Committing…"
              ) : (
                <>
                  {files}
                  {branch === null ? null : (
                    <>
                      {" to "}
                      <b className="font-bold">{branch}</b>
                    </>
                  )}
                </>
              )}
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent className="flex items-center gap-2">
          {staged === 0 ? "Pick some files first" : "Commit the picked files"}
          <KbdGroup>
            <Kbd>⌘</Kbd>
            <Kbd>↩</Kbd>
          </KbdGroup>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
