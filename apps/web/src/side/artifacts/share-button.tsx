import { type ArtifactDetail, ArtifactFailed, SHARE_FAILURE_COPY } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToolbarButton } from "@/components/ui/toolbar";
import { artifactPublished } from "@/data/artifacts";
import { call } from "@/data/connection";
import { isRemoteWindow } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";

/*
 * Share: a link to a copy of the artifact's newest version, for anyone who has it and signs in.
 * The copy changes only when the owner updates it; ending the share deletes it.
 */

type Failure = { readonly text: string; readonly signIn: boolean };

export function ShareButton({ detail }: { detail: ArtifactDetail }) {
  const { artifact, share } = detail;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [copied, setCopied] = useState(false);
  // Only the Mac that holds the artifact shares it.
  if (isRemoteWindow()) return null;

  const act = async (what: "share" | "end"): Promise<void> => {
    setBusy(true);
    setFailure(null);
    setCopied(false);
    const r = await call<unknown, unknown>((c) => (what === "share" ? c.ShareArtifact({ id: artifact.id }) : c.UnshareArtifact({ id: artifact.id })));
    if (r.ok) await artifactPublished(artifact.id);
    else {
      const reason = r.error instanceof ArtifactFailed ? r.error.reason : null;
      const fallback = what === "share" ? "Couldn't share it. Try again." : "Couldn't stop sharing it. The link still works.";
      setFailure({ text: (reason === null ? undefined : SHARE_FAILURE_COPY[reason]) ?? fallback, signIn: reason === "signed-out" });
    }
    setBusy(false);
  };
  const copy = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setFailure({ text: "Couldn't copy the link. Select it and copy it.", signIn: false });
    }
  };
  const older = share !== undefined && share.updatedMs !== artifact.updatedMs;

  return (
    <Popover
      onOpenChange={() => {
        setFailure(null);
        setCopied(false);
      }}
    >
      <PopoverTrigger asChild>
        <ToolbarButton data-testid="artifact-share" aria-label={share === undefined ? "Share" : "Shared by link"} title={share === undefined ? "Share" : "Shared by link"} className={share === undefined ? undefined : "text-text"}>
          <Icon name="link" />
        </ToolbarButton>
      </PopoverTrigger>
      <PopoverContent align="end" data-testid="artifact-share-panel" className="flex flex-col gap-3 p-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-ui-base font-medium text-text">{share === undefined ? "Share by link" : "Shared by link"}</h3>
          <p className="text-ui-sm text-text-muted">
            {share === undefined
              ? "A copy of the newest version goes online. Anyone with the link sees it after signing in to an Aftermath account."
              : older
                ? "The link shows an older state of this artifact."
                : "Anyone with the link sees the newest version after signing in to an Aftermath account."}
          </p>
        </div>
        {share === undefined ? null : (
          <div className="flex gap-2">
            <Input readOnly aria-label="Link" data-testid="artifact-share-link" value={share.url} onFocus={(e) => e.currentTarget.select()} className="min-w-0 flex-1" />
            <Button type="button" variant="outline" size="sm" data-testid="artifact-share-copy" onClick={() => void copy(share.url)}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        )}
        {failure === null ? null : (
          <p role="alert" className="text-ui-sm text-status-danger">
            {failure.text}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {failure?.signIn === true ? (
            <Button type="button" variant="outline" size="sm" onClick={() => openSettingsTab("accounts")}>
              Sign in
            </Button>
          ) : null}
          {share === undefined ? null : (
            <Button type="button" variant="ghost" size="sm" data-testid="artifact-unshare" disabled={busy} onClick={() => void act("end")}>
              Stop sharing
            </Button>
          )}
          {share === undefined || older ? (
            <Button type="button" size="sm" data-testid="artifact-share-start" disabled={busy} onClick={() => void act("share")}>
              {busy ? "Sharing…" : share === undefined ? "Create link" : "Update link"}
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
