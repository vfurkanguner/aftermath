import type { KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

/** How the picked files are committed: as a new commit, that and a push, or into the last commit. */
export type CommitWay = "commit" | "push" | "amend";

/**
 * The Changes tab's commit: the message with "Write the message" in it, then the button that says
 * how many files go in, its other ways behind the arrow. Under it, the files' boxes pick them.
 */
export function CommitLine({
  message,
  picked,
  blocked,
  busy,
  drafting,
  canPush,
  canAmend,
  onMessage,
  onDraft,
  onCommit,
}: {
  readonly message: string;
  /** How many files are in the commit. */
  readonly picked: number;
  /** Nothing may be written here now (a merge in progress, a running agent). */
  readonly blocked: boolean;
  readonly busy: CommitWay | null;
  readonly drafting: boolean;
  readonly canPush: boolean;
  readonly canAmend: boolean;
  readonly onMessage: (message: string) => void;
  readonly onDraft: () => void;
  readonly onCommit: (way: CommitWay) => void;
}) {
  const idle = !blocked && busy === null;
  const written = message.trim() !== "";
  const ready = idle && picked > 0 && written;
  const files = picked === 0 ? "Commit" : `Commit ${picked} ${picked === 1 ? "file" : "files"}`;
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing || !ready) return;
    e.preventDefault();
    onCommit("commit");
  };
  return (
    <div data-testid="changes-commit" className="flex shrink-0 flex-col gap-2 px-3.5 pb-3">
      <div className="flex items-start rounded-lg pr-1.5 pl-3 shadow-outline focus-within:ring-2 focus-within:ring-ring/60">
        <Textarea
          data-testid="changes-message"
          aria-label="Commit message"
          placeholder="Commit message"
          rows={1}
          value={message}
          disabled={blocked}
          onChange={(e) => onMessage(e.target.value)}
          onKeyDown={onKey}
          className="max-h-40 min-h-9 flex-1 resize-none rounded-none border-0 bg-transparent px-0 py-2 text-ui-base shadow-none placeholder:text-s3-muted focus-visible:ring-0 dark:bg-transparent"
        />
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          data-testid="changes-draft"
          aria-label={drafting ? "Writing the message…" : "Write the message"}
          title={picked === 0 ? "Pick some files first" : "Write the message"}
          disabled={!idle || picked === 0 || drafting}
          onClick={onDraft}
          className="mt-1.5 text-s3-muted"
        >
          {drafting ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
        </Button>
      </div>
      <div className="flex gap-px">
        <Button
          type="button"
          size="sm"
          data-testid="changes-commit-button"
          disabled={!ready}
          title={picked === 0 ? "Pick some files first" : written ? undefined : "Write a message first"}
          onClick={() => onCommit("commit")}
          className="h-8.5 min-w-0 flex-1 rounded-lg rounded-r-none font-semibold"
        >
          {busy === null ? null : <Spinner className="size-icon-sm" />}
          <span className="truncate">{busy === null ? files : busy === "push" ? "Committing and pushing…" : busy === "amend" ? "Adding…" : "Committing…"}</span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" data-testid="changes-commit-more" aria-label="More ways to commit" title="Commit and push, amend" disabled={!idle} className="h-8.5 w-8.5 rounded-lg rounded-l-none">
              <Icon name="chevronDown" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuItem data-testid="changes-commit-push" disabled={!ready || !canPush} onSelect={() => onCommit("push")}>
              <Icon name="push" size="sm" />
              Commit and push
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="changes-commit-amend" disabled={!idle || !canAmend || (picked === 0 && !written)} onSelect={() => onCommit("amend")}>
              <Icon name="commit" size="sm" />
              {picked === 0 ? "Reword the last commit" : "Add to the last commit"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
