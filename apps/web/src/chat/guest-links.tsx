import {
  GUEST_COPY,
  GUEST_LINK_DEFAULT_HOURS,
  GUEST_LINK_HOURS,
  GUEST_PATH_PREFIX,
  type GuestLink,
  type GuestUnreachable,
  guestUnreachableCopy,
  type HeldGuestMessage,
} from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";

/*
 * Cloud 4c, guest links (the owner's side): "Share with a guest…" in the chat's menu makes a link
 * for this chat (one browser, expiring, revocable); a guest's messages wait above the composer with
 * Send / Dismiss, and only Send makes one a turn.
 */

const COPY = {
  description:
    "Anyone with this link can read this thread's messages and propose messages, from one browser, until it expires. They never see diffs, files, approvals or other threads. You send or dismiss what they propose.",
  lifetime: "Expires after",
  create: "Create link",
  copy: "Copy",
  copied: "Copied",
  shownOnce: "Copy it now: it is shown only once.",
  links: "Links",
  none: "No links yet.",
  close: "Close",
  waitingHint: "Waits for you",
} as const;

const HOURS_LABEL: Readonly<Record<number, string>> = { 1: "1 hour", 24: "24 hours", 168: "7 days" };
const HELD_POLL_MS = 3000;

/**
 * The link on this Mac's own loopback server (`http://127.0.0.1:<port>/guest/<token>`): it opens
 * only in a browser on this Mac. Offered, labelled so, only when the host has no route another
 * device reaches, and never in a host's window (that loopback is this Mac's, not the chat's host).
 */
const thisMacUrl = (token: string): string | null => {
  if (isRemoteWindow()) return null;
  try {
    const config = window.aftermath;
    if (!config) return null;
    const url = new URL(config.serverUrl);
    url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
    return `${url.origin}${GUEST_PATH_PREFIX}/${token}`;
  } catch {
    return null;
  }
};

interface Made {
  /** The host's URLs a guest on another device opens (LAN, then tailnet), from `CreateGuestLink`. */
  readonly urls: ReadonlyArray<string>;
  /** Why `urls` is empty (null when it is not). */
  readonly unreachable: GuestUnreachable | null;
  /** Only when `urls` is empty and the chat's host is this Mac: this Mac's own link. */
  readonly local: string | null;
}

function UrlRow({ url, testId, label }: { url: string; testId: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      {label === undefined ? null : <span className="shrink-0 text-ui-sm text-text-muted">{label}</span>}
      <input
        readOnly
        data-testid={testId}
        value={url}
        onFocus={(e) => e.currentTarget.select()}
        className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2 py-1 font-mono text-ui-sm text-text"
      />
      <Button type="button" size="sm" variant="ghost" data-testid={`${testId}-copy`} onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true))}>
        {copied ? COPY.copied : COPY.copy}
      </Button>
    </div>
  );
}

const linkState = (link: GuestLink, now: number): string => {
  if (link.revokedAt !== null) return "Revoked";
  if (link.expiresAt <= now) return "Expired";
  return `${link.bound ? "Opened" : "Not opened yet"} · expires ${new Date(link.expiresAt).toLocaleString()}`;
};

/** The chat menu's dialog: make a link (the owner picks how long), copy it, revoke links. */
export function GuestLinkDialog({ threadId, open, onClose }: { threadId: string; open: boolean; onClose: () => void }) {
  const [hours, setHours] = useState<number>(GUEST_LINK_DEFAULT_HOURS);
  const [links, setLinks] = useState<ReadonlyArray<GuestLink>>([]);
  const [made, setMade] = useState<Made | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const r = await call((c) => c.ListGuestLinks({ threadId }));
    if (r.ok) setLinks(r.value);
  }, [threadId]);

  useEffect(() => {
    if (!open) return;
    setMade(null);
    setError(null);
    void reload();
  }, [open, reload]);

  const create = async () => {
    setBusy(true);
    const r = await call((c) => c.CreateGuestLink({ threadId, hours }));
    setBusy(false);
    if (!r.ok) return setError(actionErrorCopy(r.error));
    const { urls, unreachable } = r.value;
    // A direct (cloud/server) host's chat is not on this Mac: its loopback link would not open it.
    const local = urls.length === 0 && unreachable !== "host" ? thisMacUrl(r.value.token) : null;
    setMade({ urls, unreachable, local });
    void reload();
  };

  const revoke = async (linkId: string) => {
    const r = await call((c) => c.RevokeGuestLink({ linkId }));
    if (!r.ok) setError(actionErrorCopy(r.error));
    void reload();
  };

  const now = Date.now();
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="guest-link-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{GUEST_COPY.createLink}</DialogTitle>
          <DialogDescription>{COPY.description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-ui-base">
          <label className="flex items-center gap-3">
            <span className="text-text-muted">{COPY.lifetime}</span>
            <select
              data-testid="guest-link-hours"
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
              className="rounded-md border border-border bg-surface px-2 py-1 text-text"
            >
              {GUEST_LINK_HOURS.map((h) => (
                <option key={h} value={h}>
                  {HOURS_LABEL[h] ?? `${h} hours`}
                </option>
              ))}
            </select>
            <Button type="button" size="sm" data-testid="guest-link-create" disabled={busy} onClick={() => void create()}>
              {COPY.create}
            </Button>
          </label>
          {made !== null ? (
            <div className="flex flex-col gap-1">
              {made.urls.map((url, i) => (
                <UrlRow key={url} url={url} testId={i === 0 ? "guest-link-url" : "guest-link-url-other"} />
              ))}
              {made.urls.length === 0 ? (
                <>
                  <span role="status" data-testid="guest-link-unreachable" className="text-ui-sm text-warn">
                    {guestUnreachableCopy(made.unreachable ?? "remote-off")}
                  </span>
                  {made.local === null ? null : <UrlRow url={made.local} testId="guest-link-url-local" label={GUEST_COPY.thisMacOnly} />}
                </>
              ) : null}
              <span className="text-ui-sm text-text-muted">{COPY.shownOnce}</span>
            </div>
          ) : null}
          {error !== null ? (
            <div role="alert" className="text-danger">
              {error}
            </div>
          ) : null}
          <div className="flex flex-col gap-1">
            <span className="text-text-muted">{COPY.links}</span>
            {links.length === 0 ? <span className="text-text-muted">{COPY.none}</span> : null}
            <ul className="flex flex-col gap-1">
              {links.map((link) => {
                const live = link.revokedAt === null && link.expiresAt > now;
                return (
                  <li key={link.id} data-testid="guest-link-row" data-live={live} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-text">{linkState(link, now)}</span>
                    {live ? (
                      <Button type="button" size="sm" variant="ghost" data-testid="guest-link-revoke" onClick={() => void revoke(link.id)}>
                        {GUEST_COPY.revoke}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {COPY.close}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The guests' held messages, docked above the composer like the queue: each with Send (it becomes
 * a turn, attributed "guest via <owner>") and Dismiss. Polled while the chat is open.
 */
export function HeldGuestMessages({ threadId }: { threadId: string }) {
  // Guest links are the host owner's (OWNER_REMOTE): a paired member's calls would only be refused.
  if (!useIsHostOwner()) return null;
  return <HeldGuestTray threadId={threadId} />;
}

function HeldGuestTray({ threadId }: { threadId: string }) {
  const [held, setHeld] = useState<ReadonlyArray<HeldGuestMessage>>([]);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const r = await call((c) => c.ListHeldGuestMessages({ threadId }));
    if (r.ok) setHeld(r.value);
  }, [threadId]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), HELD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const decide = async (id: string, send: boolean) => {
    const r = await call((c) => (send ? c.SendGuestMessage({ id }) : c.DismissGuestMessage({ id })));
    setError(r.ok ? null : actionErrorCopy(r.error));
    void reload();
  };

  if (held.length === 0) return null;
  return (
    <section
      data-testid="held-guest-messages"
      aria-label={GUEST_COPY.heldTitle}
      className="mx-3 flex flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border bg-surface/60"
    >
      <header className="flex h-8 shrink-0 items-center gap-2 pr-1.5 pl-4 text-ui-sm">
        <Icon name="account" size="sm" aria-hidden="true" className="shrink-0 text-text-muted" />
        <span className="font-medium text-text">{GUEST_COPY.heldTitle}</span>
        <span className="min-w-0 flex-1 truncate text-text-muted">{error ?? COPY.waitingHint}</span>
      </header>
      <ol className="flex flex-col border-t border-border/60 py-1">
        {held.map((message) => (
          <li key={message.id} data-testid="held-guest-message" className="flex items-center gap-2.5 pr-1.5 pl-4 text-ui-base">
            <span data-testid="held-guest-message-text" title={message.text} className="min-w-0 flex-1 truncate text-text">
              {message.text}
            </span>
            <Button type="button" size="sm" data-testid="held-guest-send" className="h-6 px-2 text-ui-sm" onClick={() => void decide(message.id, true)}>
              {GUEST_COPY.send}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="held-guest-dismiss"
              className="h-6 px-2 text-ui-sm"
              onClick={() => void decide(message.id, false)}
            >
              {GUEST_COPY.dismiss}
            </Button>
          </li>
        ))}
      </ol>
    </section>
  );
}
