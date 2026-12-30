import { type ForgeKind, type ForgePlace, type ForgeRefused } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { BrandLogo } from "@/components/brand-logo";
import type { BrandLogoId } from "@/components/brand-logo-map";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, dialogFooterButton } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";

/*
 * Connecting GitLab, Bitbucket, Gitea or Forgejo (Git-connect-gitlab, Git-connect-bitbucket), and
 * the button for it where a project's pull requests cannot be read yet (Git-not-connected).
 */

export type ForgeKindOrGithub = ForgeKind | "github";

const LOGO_BY_NAME: Readonly<Record<string, BrandLogoId>> = { Codeberg: "codeberg", Forgejo: "forgejo" };
export const forgeLogo = (kind: ForgeKindOrGithub, name = ""): BrandLogoId => LOGO_BY_NAME[name] ?? kind;

export function ForgeTile({ kind, name, className }: { readonly kind: ForgeKindOrGithub; readonly name?: string; readonly className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg bg-s3-fill text-text", className)}>
      <BrandLogo id={forgeLogo(kind, name)} />
    </span>
  );
}

const TITLE: Readonly<Record<ForgeKind, string>> = { gitlab: "GitLab", bitbucket: "Bitbucket", gitea: "Gitea or Forgejo" };
const USUAL_HOST: Readonly<Record<ForgeKind, string>> = { gitlab: "gitlab.com", bitbucket: "bitbucket.org", gitea: "codeberg.org" };
/** What the token must be let to do, in the words of the page that makes it. */
const MAY: Readonly<Record<ForgeKind, string>> = {
  gitlab: "Give it the api scope.",
  bitbucket: "Let it read your account and workspace, and read and write repositories, pull requests and pipelines.",
  gitea: "Let it read your user, and read and write repositories and issues.",
};

/** The page that makes a token, at the typed address (pure). */
export const tokenPage = (kind: ForgeKind, address: string): string => {
  if (kind === "bitbucket") return "https://id.atlassian.com/manage-profile/security/api-tokens";
  const typed = address.trim() || USUAL_HOST[kind];
  let base = `https://${USUAL_HOST[kind]}`;
  try {
    const u = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
    base = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    // Not an address yet: the usual one.
  }
  return kind === "gitlab" ? `${base}/-/user_settings/personal_access_tokens?name=Aftermath&scopes=api` : `${base}/user/settings/applications`;
};

const refusedWords = (kind: ForgeKind, error: unknown): string => {
  switch ((error as Partial<ForgeRefused> | undefined)?.reason) {
    case "address":
      return "That is not a server's address. It starts with https.";
    case "not-there":
      return `No ${TITLE[kind]} answers there. Check the address${kind === "gitlab" ? "" : " and what the token may do"}.`;
    case "token":
      return kind === "bitbucket" ? "Bitbucket did not accept this token. Check the email and what the token may do." : "It did not accept this token. Check what the token may do.";
    case "offline":
      return "It does not answer. Check the address and your connection.";
    case "locked":
      return "This machine has no data key, so it cannot store a token.";
    default:
      return "That did not work. Try again.";
  }
};

function Field({ label, testId, end, ...props }: { readonly label: string; readonly testId: string; readonly end?: ReactNode } & Omit<React.ComponentProps<typeof Input>, "id">) {
  return (
    <div className="flex flex-col gap-1.5 text-ui-sm font-medium text-text">
      <span className="flex items-baseline justify-between">
        <label htmlFor={testId}>{label}</label>
        {end}
      </span>
      <Input id={testId} data-testid={testId} autoComplete="off" spellCheck={false} {...props} />
    </div>
  );
}

export function ConnectForgeDialog({ kind, host, onClose, onConnected }: { readonly kind: ForgeKind; readonly host?: string | undefined; readonly onClose: () => void; readonly onConnected: () => void }) {
  const [address, setAddress] = useState(host === undefined || host === USUAL_HOST[kind] ? "" : host);
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const complete = token.trim() !== "" && (kind !== "bitbucket" || email.trim() !== "");
  const connect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const r = await call((c) => c.ConnectForge({ kind, address: address.trim(), token: token.trim(), ...(kind === "bitbucket" ? { email: email.trim() } : {}) }));
    setBusy(false);
    if (!r.ok) return setError(refusedWords(kind, r.error));
    onConnected();
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="connect-forge" data-kind={kind} showCloseButton={false} className="flex max-h-[90dvh] w-105 flex-col gap-0 overflow-y-auto rounded-dialog border-sidebar-line bg-bg p-5.5 sm:max-w-105">
        <div className="flex items-center gap-3">
          <ForgeTile kind={kind} />
          <div className="min-w-0">
            <DialogTitle className="text-ui-dialog font-bold text-text">Connect {TITLE[kind]}</DialogTitle>
            <DialogDescription className="mt-0.5 text-ui-sm text-text-muted">{kind === "bitbucket" ? "For pull requests and checks" : "For pull requests, checks and issues"}</DialogDescription>
          </div>
        </div>
        <form
          className="mt-5 flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            // A form in a portal still bubbles to the one around it (New pull request).
            e.stopPropagation();
            if (complete && !busy) void connect();
          }}
        >
          {kind === "bitbucket" ? (
            <Field label="Atlassian email" testId="connect-forge-email" type="email" autoFocus maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} />
          ) : (
            <Field label="Address" testId="connect-forge-address" placeholder={USUAL_HOST[kind]} maxLength={300} value={address} onChange={(e) => setAddress(e.target.value)} />
          )}
          <Field
            label={kind === "bitbucket" ? "API token" : "Access token"}
            testId="connect-forge-token"
            type="password"
            autoFocus={kind !== "bitbucket"}
            maxLength={1000}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            end={
              <a data-testid="connect-forge-make" href={tokenPage(kind, address)} target="_blank" rel="noreferrer" title={MAY[kind]} className="text-text-muted underline underline-offset-3 hover:text-text">
                Make one
              </a>
            }
          />
          <p className="flex items-start gap-2 text-ui-sm text-text-muted">
            <Icon name="lock" size="sm" className="mt-0.5 shrink-0" />
            {MAY[kind]} It stays encrypted on this Mac.
          </p>
          {error === null ? null : (
            <p data-testid="connect-forge-error" role="alert" className="text-ui-sm text-status-danger">
              {error}
            </p>
          )}
          <div className="mt-1.5 flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" className={dialogFooterButton.secondary} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" data-testid="connect-forge-submit" size="sm" className={dialogFooterButton.primary} disabled={!complete || busy}>
              {busy ? "Connecting…" : "Connect"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Connect GitLab" with its dialog; nothing in another machine's window, where only its owner can. */
export function ConnectForgeButton({ place, onConnected, ...props }: { readonly place: ForgePlace; readonly onConnected: () => void } & Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "className">) {
  const [open, setOpen] = useState(false);
  if (isRemoteWindow()) return null;
  return (
    <>
      <Button type="button" data-testid="connect-forge-open" {...props} onClick={() => setOpen(true)}>
        Connect {place.name}
      </Button>
      {open ? <ConnectForgeDialog kind={place.kind} host={place.host} onClose={() => setOpen(false)} onConnected={onConnected} /> : null}
    </>
  );
}

/** A project's list, before anybody is signed in where it lives. */
export function NotConnected({ place, what, projectName, onConnected }: { readonly place: ForgePlace; readonly what: string; readonly projectName: string; readonly onConnected: () => void }) {
  return (
    <EmptyState
      data-testid="forge-not-connected"
      mark={<ForgeTile kind={place.kind} name={place.name} className="size-11" />}
      title={`Connect ${place.name} to see ${what}`}
      description={isRemoteWindow() ? "Its owner can, on that machine." : `${projectName} lives on ${place.host}.`}
      action={isRemoteWindow() ? undefined : <ConnectForgeButton place={place} onConnected={onConnected} />}
    />
  );
}
