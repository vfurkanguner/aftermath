import { isGeneralProject, type Thread } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { useRemoteAccounts } from "@/settings/remote-accounts";
import { GuestLinkDialog } from "./guest-links";

/*
 * The header's Share: who can read this thread now, and a link for someone else. Who reads it is the
 * project's (the people given the project under Remote access), so it is said here, not picked.
 */

const COPY = {
  button: "Share",
  private: "Private",
  onlyYou: "Only you",
  everyone: "Everyone on the project can read it",
  link: "Guest link",
  linkHolders: "Whoever has the link can read it",
  copyLink: "Copy link",
  linkNote: "Someone else can read it with a link",
} as const;

function Row({ icon, label, note, testId }: { readonly icon: IconName; readonly label: string; readonly note: string; readonly testId: string }) {
  return (
    <div data-testid={testId} className="flex items-center gap-3 rounded-lg bg-s3-fill px-3 py-2">
      <Icon name={icon} size="sm" className="shrink-0 text-text-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-medium text-text">{label}</span>
        <span className="text-ui-sm text-text-muted">{note}</span>
      </span>
      <Icon name="check" size="sm" className="shrink-0 text-text" />
    </div>
  );
}

/** Read while the menu is open. Nothing until it is known: "Only you" is never a guess. */
function WhoReads({ thread }: { readonly thread: Thread }) {
  const { projectId } = thread;
  const { accounts } = useRemoteAccounts();
  const [linked, setLinked] = useState<boolean | null>(null);
  useEffect(() => {
    void call((c) => c.ListGuestLinks({ threadId: thread.id })).then((r) => {
      if (r.ok) setLinked(r.value.some((l) => l.revokedAt === null && l.expiresAt > Date.now()));
    });
  }, [thread.id]);
  const project = useWorkspace()?.projects.find((p) => p.project.id === projectId)?.project;
  if (accounts === null || linked === null) return null;
  const shared = accounts.some((a) => a.kind === "person" && a.grants.includes(projectId));
  const named = shared && project !== undefined && !isGeneralProject(project);
  return (
    <>
      {named ? <Row testId="share-project" icon="folder" label={project.name} note={COPY.everyone} /> : null}
      {linked ? <Row testId="share-linked" icon="link" label={COPY.link} note={COPY.linkHolders} /> : null}
      {named || linked ? null : <Row testId="share-private" icon="lock" label={COPY.private} note={COPY.onlyYou} />}
    </>
  );
}

export function ShareMenu({ thread }: { readonly thread: Thread }) {
  const [open, setOpen] = useState(false);
  const [linking, setLinking] = useState(false);
  // Links are the host owner's, as the options menu's "Share with a guest".
  if (!useIsHostOwner() || thread.parentThreadId !== null) return null;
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
          {/* A host's window does not list that host's people. */}
          {isRemoteWindow() ? null : <WhoReads thread={thread} />}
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
        </PopoverContent>
      </Popover>
      <GuestLinkDialog threadId={thread.id} open={linking} onClose={() => setLinking(false)} />
    </>
  );
}
