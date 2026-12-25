import { isGeneralProject, type Thread } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { call } from "@/data/connection";
import { setThreadShared, useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { useHostSelf } from "@/remote/remote-config";
import { GuestLinkDialog } from "./guest-links";

/*
 * The header's Share: who on the project reads this thread, and a link for someone else. A thread is
 * private until its owner, or the person who started it, shares it here. A card's thread is the
 * board's, so everyone on the project reads it.
 */

const COPY = {
  button: "Share",
  who: "Who can read this thread",
  private: "Private",
  onlyYou: "Only you",
  onlyYouAnd: (name: string) => `Only you and ${name}`,
  projectOwner: "the project’s owner",
  nobodyOnProject: "Nobody else on the project",
  everyone: "Everyone on the project can read it",
  link: "Guest link",
  linkHolders: "Whoever has the link can read it",
  copyLink: "Copy link",
  linkNote: "Someone else can read it with a link",
} as const;

interface RowProps {
  readonly icon: IconName;
  readonly label: string;
  readonly note: string;
}

function RowText({ icon, label, note, on }: RowProps & { readonly on: boolean }) {
  return (
    <>
      <Icon name={icon} size="sm" className={cn("shrink-0", on ? "text-text" : "text-text-muted")} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-medium text-text">{label}</span>
        <span className="text-ui-sm text-text-muted">{note}</span>
      </span>
      {on ? <Icon name="check" size="sm" className="shrink-0 text-text" /> : null}
    </>
  );
}

const ROW = "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left";

/** The two choices as drawn; `onPick` absent: only the one that holds, said and not picked. */
function WhoReads({ thread, linked, mine, onPick }: { readonly thread: Thread; readonly linked: boolean; readonly mine: boolean; readonly onPick: ((shared: boolean) => void) | null }) {
  const project = useWorkspace()?.projects.find((p) => p.project.id === thread.projectId)?.project;
  const shared = thread.private !== true;
  const other = mine ? COPY.projectOwner : thread.startedBy?.name;
  const rows = [
    { value: false, testId: "share-private", icon: "lock", label: COPY.private, note: linked ? COPY.nobodyOnProject : other === undefined ? COPY.onlyYou : COPY.onlyYouAnd(other) },
    { value: true, testId: "share-project", icon: "folder", label: project?.name ?? "", note: COPY.everyone },
  ] as const;
  const group = useRef<HTMLDivElement>(null);
  if (onPick === null) {
    const held = rows[shared ? 1 : 0];
    return (
      <div data-testid={held.testId} className={cn(ROW, "bg-s3-fill")}>
        <RowText {...held} on />
      </div>
    );
  }
  return (
    <div
      ref={group}
      role="radiogroup"
      aria-label={COPY.who}
      onKeyDown={(e) => {
        if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
        e.preventDefault();
        // Two choices: any arrow goes to the other one. It takes the focus only: sharing is a press.
        for (const radio of group.current?.querySelectorAll<HTMLElement>("[role=radio]") ?? []) {
          if (radio !== document.activeElement) return radio.focus();
        }
      }}
    >
      {rows.map(({ value, testId, ...row }) => (
        <button
          key={testId}
          type="button"
          role="radio"
          aria-checked={shared === value}
          tabIndex={shared === value ? 0 : -1}
          data-testid={testId}
          className={cn(ROW, "outline-none hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60", shared === value && "bg-s3-fill")}
          onClick={() => {
            if (shared !== value) onPick(value);
          }}
        >
          <RowText {...row} on={shared === value} />
        </button>
      ))}
    </div>
  );
}

export function ShareMenu({ thread }: { readonly thread: Thread }) {
  const [open, setOpen] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linked, setLinked] = useState(false);
  const self = useHostSelf();
  const project = useWorkspace()?.projects.find((p) => p.project.id === thread.projectId)?.project;
  const isOwner = self?.isOwner === true;
  useEffect(() => {
    if (!open || !isOwner) return;
    void call((c) => c.ListGuestLinks({ threadId: thread.id })).then((r) => {
      if (r.ok) setLinked(r.value.some((l) => l.revokedAt === null && l.expiresAt > Date.now()));
    });
  }, [open, isOwner, thread.id]);
  // The owner's, or the person's who started it.
  const mine = self !== null && !isOwner && thread.startedBy?.accountId === self.accountId;
  if ((!isOwner && !mine) || thread.parentThreadId !== null) return null;
  const canPick = thread.card === undefined && project !== undefined && !isGeneralProject(project);
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="quiet" size="row" data-testid="thread-share-button" aria-label="Share this thread">
            <Icon name="account" size="sm" aria-hidden="true" />
            <span className="@max-md/panel:hidden">{COPY.button}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent data-testid="share-menu" align="end" className="flex flex-col gap-1 p-1.5">
          <WhoReads thread={thread} linked={linked} mine={mine} onPick={canPick ? (shared) => void setThreadShared(thread.id, shared) : null} />
          {linked ? (
            <div data-testid="share-linked" className={ROW}>
              <RowText icon="link" label={COPY.link} note={COPY.linkHolders} on={false} />
            </div>
          ) : null}
          {isOwner ? (
            <div className="flex items-center justify-between gap-2 py-1 pr-1 pl-3 text-ui-sm text-text-muted">
              {COPY.linkNote}
              <Button
                type="button"
                variant="quiet"
                size="sm"
                data-testid="share-copy-link"
                onClick={() => {
                  setOpen(false);
                  setLinking(true);
                }}
              >
                <Icon name="link" size="sm" />
                {COPY.copyLink}
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      <GuestLinkDialog threadId={thread.id} open={linking} onClose={() => setLinking(false)} />
    </>
  );
}
