import { type ArtifactSharing, ArtifactFailed, SHARE_FAILURE_COPY, type SharingChange } from "@aftermath/contracts";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { call } from "@/data/connection";
import { readEmails } from "./share-people";

/*
 * Who a shared artifact's link opens for: people by email, and one choice for everyone else. Read
 * from the account's server each time the panel opens; nothing of it is kept on this Mac.
 */

const COPY = {
  invite: "Invite",
  email: "Email addresses",
  notEmail: (what: string) => `“${what}” is not an email address.`,
  unsent: (who: string) => `No email went to ${who}. Send them the link yourself.`,
  remove: (who: string) => `Remove ${who}`,
  who: "Who can open it",
  load: "Couldn't read who can open it. Try again.",
  change: "Couldn't change who can open it. Try again.",
  invited: "Only people invited",
  team: (name: string) => `Everyone in ${name}`,
  account: "Anyone with an Aftermath account",
  anyone: "Anyone with the link",
  notes: {
    invited: "They sign in with the address you invite.",
    team: "They sign in with their Aftermath account.",
    account: "They need the link and an Aftermath account.",
    anyone: "No sign-in needed. Anyone who gets the link can open it.",
  },
} as const;
const ICONS: Readonly<Record<ArtifactSharing["access"], IconName>> = { invited: "lock", team: "organization", account: "account", anyone: "web" };
const TEAM = "team:";
/** An organization the owner has left: still the link's, but no longer theirs to pick. */
const LEFT_TEAM = "your former organization";

export interface ShareFailure {
  readonly text: string;
  readonly signIn: boolean;
}
export const shareFailure = (error: unknown, fallback: string): ShareFailure => {
  const reason = error instanceof ArtifactFailed ? error.reason : null;
  return { text: (reason === null ? undefined : SHARE_FAILURE_COPY[reason]) ?? fallback, signIn: reason === "signed-out" };
};

export function ShareAccess({ id, onFailure }: { readonly id: string; readonly onFailure: (failure: ShareFailure | null) => void }) {
  const [sharing, setSharing] = useState<ArtifactSharing | null>(null);
  const [text, setText] = useState("");
  const [wrong, setWrong] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let open = true;
    void call<ArtifactSharing, unknown>((c) => c.GetArtifactSharing({ id })).then((r) => {
      if (!open) return;
      if (r.ok) setSharing(r.value);
      else onFailure(shareFailure(r.error, COPY.load));
    });
    return () => {
      open = false;
    };
    // `onFailure` is a state setter.
  }, [id, onFailure]);
  if (sharing === null) return null;

  const change = async (what: SharingChange): Promise<boolean> => {
    setBusy(true);
    onFailure(null);
    const r = await call<ArtifactSharing, unknown>((c) => c.SetArtifactSharing({ id, change: what }));
    if (r.ok) setSharing(r.value);
    else onFailure(shareFailure(r.error, COPY.change));
    setBusy(false);
    return r.ok;
  };
  const invite = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const read = readEmails(text);
    if (read.wrong.length > 0) return setWrong(read.wrong[0]!);
    if (read.emails.length > 0 && (await change({ add: read.emails }))) setText("");
  };

  const value = sharing.access === "team" ? `${TEAM}${sharing.teamId ?? ""}` : sharing.access;
  const teams = sharing.access === "team" && !sharing.teams.some((t) => t.id === sharing.teamId) ? [...sharing.teams, { id: sharing.teamId ?? "", name: LEFT_TEAM }] : sharing.teams;
  const pick = (v: string): void => {
    void change(v.startsWith(TEAM) ? { access: "team", teamId: v.slice(TEAM.length) } : { access: v as ArtifactSharing["access"] });
  };

  return (
    <>
      <div className="flex flex-col gap-1">
        <form className="flex gap-2" onSubmit={(e) => void invite(e)}>
          <Input
            aria-label={COPY.email}
            placeholder={COPY.email}
            data-testid="artifact-share-email"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={wrong !== null}
            value={text}
            onChange={(e) => {
              setText(e.currentTarget.value);
              setWrong(null);
            }}
            className="min-w-0 flex-1"
          />
          <Button type="submit" variant="outline" className="shrink-0" data-testid="artifact-share-invite" disabled={busy || text.trim() === ""}>
            {COPY.invite}
          </Button>
        </form>
        {wrong === null ? null : (
          <p role="alert" className="text-ui-sm text-status-danger">
            {COPY.notEmail(wrong)}
          </p>
        )}
        {sharing.unsent.length === 0 ? null : (
          <p role="status" className="text-ui-sm text-text-muted">
            {COPY.unsent(sharing.unsent.join(", "))}
          </p>
        )}
      </div>
      {sharing.people.length === 0 ? null : (
        <ul className="flex max-h-36 flex-col overflow-y-auto">
          {sharing.people.map((email) => (
            <li key={email} data-testid="artifact-share-person" className="flex h-8 shrink-0 items-center gap-2 text-ui-base text-text">
              <Icon name="mail" className="shrink-0 text-text-muted" />
              <span className="min-w-0 flex-1 truncate" title={email}>
                {email}
              </span>
              <Button type="button" variant="quiet" size="icon-xs" aria-label={COPY.remove(email)} title={COPY.remove(email)} disabled={busy} onClick={() => void change({ remove: [email] })}>
                <Icon name="close" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-col gap-1">
        <Select value={value} onValueChange={pick} disabled={busy}>
          <SelectTrigger aria-label={COPY.who} data-testid="artifact-share-access" data-access={sharing.access} icon={ICONS[sharing.access]} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value="invited">{COPY.invited}</SelectItem>
            {teams.map((t) => (
              <SelectItem key={t.id} value={`${TEAM}${t.id}`}>
                {COPY.team(t.name)}
              </SelectItem>
            ))}
            {/* Only a link from before there was a choice has it. */}
            {sharing.access === "account" ? <SelectItem value="account">{COPY.account}</SelectItem> : null}
            <SelectItem value="anyone">{COPY.anyone}</SelectItem>
          </SelectContent>
        </Select>
        <p data-testid="artifact-share-note" className="text-ui-sm text-text-muted">
          {COPY.notes[sharing.access]}
        </p>
      </div>
    </>
  );
}
