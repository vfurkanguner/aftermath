import { INVITE_LINK_DAYS, INVITE_LINK_ROLES, ROLE_LABELS, type TeamInviteLink, type TeamInviteLinkPreview, type TeamRequestFailed } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { SwapIcon } from "@/components/ui/swap-icon";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { RowNote } from "./row-note";
import { inviteLinkLine } from "./organization-words";

/*
 * Settings › Organization (UI v3 `CreateOrgSheetSlack`'s "Invite link", P8c): the organization's
 * one invite link. A member manager makes it (Member or Viewer, for 1, 7 or 30 days), copies it,
 * and turns it off; making a new one turns the last off. Anyone opening it while it lives joins
 * with that role and no projects, after seeing what joining allows ("Join with a link", below).
 */

const errorOf = (error: unknown): string => (error as Partial<TeamRequestFailed> | undefined)?.message?.trim() || "Something went wrong. Try again.";

type LinkRole = (typeof INVITE_LINK_ROLES)[number];
type LinkDays = (typeof INVITE_LINK_DAYS)[number];
const DAYS_LABEL: Readonly<Record<LinkDays, string>> = { 1: "1 day", 7: "7 days", 30: "30 days" };

/**
 * The invite link row (member managers only), inside the Members section and on Create an
 * organization's invite step (P8e). `onChanged` reloads the organization, which brings the new `link`.
 */
export function InviteLinkRow({ teamId, link, onChanged }: { readonly teamId: string; readonly link: TeamInviteLink | undefined; readonly onChanged: () => void }) {
  const [role, setRole] = useState<LinkRole>("member");
  const [days, setDays] = useState<LinkDays>(7);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (work: Promise<{ readonly ok: boolean; readonly error?: unknown }>, after?: () => void) => {
    setBusy(true);
    setError(null);
    void work.then((r) => {
      setBusy(false);
      if (r.ok) {
        after?.();
        onChanged();
      } else setError(errorOf(r.error));
    });
  };
  const copy = (url: string) =>
    void navigator.clipboard
      ?.writeText(url)
      .then(() => setCopied(true))
      .catch(() => setError("Could not copy the link. Select it and copy it yourself."));

  return (
    <div data-testid="org-invite-link" data-state={link === undefined ? "none" : "live"}>
      {link === undefined ? (
        <SettingRow
          label="Invite link"
          hint="Anyone with the link can join. Make one, then copy it."
          aside={
            <>
              <Select value={role} onValueChange={(v) => setRole(v as LinkRole)}>
                <SelectTrigger data-testid="org-invite-link-role" aria-label="Joins as" size="sm" className="w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INVITE_LINK_ROLES.map((r) => (
                    <SelectItem key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={String(days)} onValueChange={(v) => setDays(Number(v) as LinkDays)}>
                <SelectTrigger data-testid="org-invite-link-days" aria-label="Expires after" size="sm" className="w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INVITE_LINK_DAYS.map((d) => (
                    <SelectItem key={d} value={String(d)}>
                      {DAYS_LABEL[d]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="org-invite-link-create"
                disabled={busy}
                onClick={() =>
                  run(call((c) => c.CreateTeamInviteLink({ teamId, role, days })), () => setCopied(false))
                }
              >
                <Icon name="link" size="sm" />
                Create link
              </Button>
            </>
          }
        />
      ) : (
        <SettingRow
          label="Invite link"
          hint={<span data-testid="org-invite-link-line">{inviteLinkLine(link, Date.now())}</span>}
          aside={
            <>
              <Button type="button" size="sm" variant="ghost" data-testid="org-invite-link-revoke" disabled={busy} onClick={() => run(call((c) => c.RevokeTeamInviteLink({ teamId })), () => setCopied(false))}>
                Turn off
              </Button>
              <Button type="button" size="sm" variant="secondary" data-testid="org-invite-link-copy" data-url={link.url} onClick={() => copy(link.url)}>
                <SwapIcon name={copied ? "check" : "link"} size="sm" />
                {copied ? "Copied" : "Copy link"}
              </Button>
            </>
          }
        />
      )}
      {error === null ? null : (
        <RowNote data-testid="org-invite-link-error" tone="danger">
          {error}
        </RowNote>
      )}
    </div>
  );
}

/** What joining allows and what it does not, in the cloud's words. */
export function ConsentLists({ consent, testId }: { readonly consent: { readonly allows: readonly string[]; readonly doesNotAllow: readonly string[] }; readonly testId: string }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-ui-sm text-text-muted">If you join, you can</span>
      <ul data-testid={`${testId}-allows`} className="flex flex-col gap-1">
        {consent.allows.map((line) => (
          <li key={line} className="flex items-start gap-2 text-ui-base text-text">
            <Icon name="check" size="sm" className="mt-0.5 shrink-0 text-status-success" />
            {line}
          </li>
        ))}
      </ul>
      <span className="text-ui-sm text-text-muted">You cannot</span>
      <ul data-testid={`${testId}-denies`} className="flex flex-col gap-1">
        {consent.doesNotAllow.map((line) => (
          <li key={line} className="flex items-start gap-2 text-ui-base text-text">
            <Icon name="close" size="sm" className="mt-0.5 shrink-0 text-text-muted" />
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The 36 px tile of a card's icon or letter. */
export function CardTile({ children }: { readonly children: ReactNode }) {
  return (
    <span aria-hidden="true" className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-sidebar-line bg-surface-2 text-text">
      {children}
    </span>
  );
}

/**
 * Join with a link: paste it, see what joining allows, then join. A section of its own, or (`card`)
 * a card of "Start or join" for someone in no organization yet.
 */
export function JoinWithLink({ onJoined, card = false, onLink }: { /** Signed out: the join dialog takes the link and keeps it through the sign-in. */ readonly onLink?: (link: string) => void; readonly onJoined?: (teamId: string, org: { readonly name: string; readonly logo?: string }) => void; readonly card?: boolean }) {
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<{ readonly link: string; readonly view: TeamInviteLinkPreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const look = () => {
    const link = text.trim();
    if (link === "") return;
    if (onLink !== undefined) return onLink(link);
    setBusy(true);
    setError(null);
    void call((c) => c.PreviewTeamInviteLink({ link })).then((r) => {
      setBusy(false);
      if (r.ok) setPreview({ link, view: r.value });
      else setError(errorOf(r.error));
    });
  };
  const join = (link: string, view: TeamInviteLinkPreview) => {
    setBusy(true);
    setError(null);
    void call((c) => c.JoinTeamByLink({ link })).then((r) => {
      setBusy(false);
      if (r.ok) {
        setPreview(null);
        setText("");
        onJoined?.(r.value.teamId, { name: view.name, ...(view.logo === undefined ? {} : { logo: view.logo }) });
      } else setError(errorOf(r.error));
    });
  };
  const form = (
        <form
          className={cn("flex min-w-0 flex-1 items-center gap-2", !card && "px-3.5 py-2.5")}
          onSubmit={(e) => {
            e.preventDefault();
            look();
          }}
        >
          <Input data-testid="org-join-link-input" aria-label="Invite link" placeholder={card ? "Paste it here" : "https://…/join/…"} value={text} onChange={(e) => setText(e.target.value)} className="min-w-0 flex-1" />
          <Button type="submit" size="sm" variant="secondary" data-testid="org-join-link-continue" disabled={busy || text.trim() === ""}>
            {busy ? "Checking…" : "Continue"}
          </Button>
        </form>
  );
  const shown =
    preview === null ? null : (
        <div data-testid="org-join-link-preview" className="flex flex-col gap-2 px-4 py-3">
          <span className="flex items-center gap-2.5">
            {preview.view.logo === undefined ? null : <img src={preview.view.logo} alt="" className="size-7 rounded-md object-cover" />}
            <span className="text-ui-base font-semibold text-text">
              {preview.view.member ? `You are already in ${preview.view.name}` : `Join ${preview.view.name} as ${ROLE_LABELS[preview.view.role]}`}
            </span>
          </span>
          {preview.view.member ? null : (
            <ConsentLists consent={preview.view.consent} testId="org-join-link" />
          )}
          <span className="flex justify-end gap-2 pt-1">
            <Button type="button" size="sm" variant="secondary" data-testid="org-join-link-cancel" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </Button>
            {preview.view.member ? null : (
              <Button type="button" size="sm" variant="primary" data-testid="org-join-link-join" disabled={busy} onClick={() => join(preview.link, preview.view)}>
                Join {preview.view.name}
              </Button>
            )}
          </span>
        </div>
    );
  const failed =
    error === null ? null : (
      <RowNote data-testid="org-join-link-error" tone="danger">
        {error}
      </RowNote>
    );
  if (card) {
    return (
      <div data-testid="org-join-link" className="rounded-card border border-sidebar-line bg-surface">
        {shown ?? (
          <div className="flex items-center gap-3.5 px-4 py-3.5">
            <CardTile>
              <Icon name="link" />
            </CardTile>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="text-ui-base font-semibold text-text">Have an invite link?</span>
              {form}
            </div>
          </div>
        )}
        {failed}
      </div>
    );
  }
  return (
    <Section data-testid="org-join-link" title="Join with a link" description="Paste an invite link someone sent you. You see what joining allows before you join">
      {shown ?? form}
      {failed}
    </Section>
  );
}
