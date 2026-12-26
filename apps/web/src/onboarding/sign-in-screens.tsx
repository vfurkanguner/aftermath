import type { AccountProvider, AuthAttemptState, AuthState, SignInOptions } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { BrandLogo } from "@/components/brand-logo";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { AftermathMark } from "@/chat/aftermath-mark";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import {
  checkState,
  clock,
  emailOffered,
  emailToSend,
  inviteLine,
  LINK_WINDOW_S,
  nextLinkIn,
  resendLabel,
  type SignInInvite,
  type SignInScreen,
  SKIP_NOTE,
  startCopy,
  webProviders,
} from "./sign-in-model";

/*
 * The sign-in screens (UI v2 Goal 6: states start, email and
 * invite; sign-in stays optional). Start: Continue with Apple, Continue with Google,
 * or an address and Continue with email, then "Skip for now". Email: "Check your email" for that
 * address, Open Mail, Resend (after a cooldown), Use a different email. Invite: the invite on top,
 * "Sign in to join", the invited address filled in, "Not you?". The way picked goes to the auth
 * Worker as its `provider` hint, so the browser opens straight on Apple or Google, or the Worker
 * sends the link at once.
 */

const PROVIDER_LABEL: Readonly<Record<Exclude<AccountProvider, "email">, string>> = {
  apple: "Continue with Apple",
  google: "Continue with Google",
};
const COPY_EMAIL = "Continue with email";
const COPY_EMAIL_LABEL = "Email address";
const COPY_EMAIL_PLACEHOLDER = "you@company.com";
const COPY_EMAIL_INVALID = "Enter an email address, like you@company.com";
const COPY_OR = "or";
const COPY_SKIP = "Skip for now";
const COPY_WAITING = "Finish signing in in your browser";
const COPY_CANCEL = "Cancel";
const COPY_DIDNT_FINISH = "Sign-in didn't finish. Try again, or skip it for now";
const COPY_REFUSED = "Sign out first, or sign in with this Mac's passkey";
const COPY_CHECK_TITLE = "Check your email";
// The link returns to this Mac's own sign-in address, so it has to be opened here.
const COPY_CHECK_NOTE = "Open it on this Mac, this window continues by itself";
// The app cannot see the Worker's answer (too many links, not sent): the browser tab shows it.
const COPY_CHECK_BROWSER = "No email after a minute? The browser tab says if it could not be sent";
const COPY_TOO_SOON = (wait: string) => `Too many links to this address. Try again in ${wait}`;
const COPY_CHECK_WAITING = "Waiting for the link";
const COPY_CHECK_EXPIRED = "The link expired before it was used. Send a new one";
const COPY_OPEN_MAIL = "Open Mail";
const COPY_OTHER_EMAIL = "Use a different email";
const COPY_NOT_YOU = "Not you?";
const COPY_OTHER_ACCOUNT = "Sign in with another account";
const COPY_SIGNED_IN = "Signed in";

/** The tall buttons of the sign-in column (UI v3: 40 px, 12 px corners). */
const TALL = "h-10 w-full gap-2 rounded-card text-ui-md font-semibold";
/** Solid: the text colour as the fill (Continue with Apple, Open Mail). */
const SOLID = "bg-text text-bg shadow-none hover:bg-text/90";
/** Line: a hairline only (Continue with Google, Continue with email, Resend). */
const LINE = "bg-transparent text-text shadow-outline hover:bg-s3-fill";

/** A screen's head: its headline and, when it has one, a line under it. */
function ScreenHead({ title, children }: { readonly title: string; readonly children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h2 data-testid="sign-in-screen-title" className="text-ui-moment font-bold text-text">
        {title}
      </h2>
      {children === undefined ? null : <p className="text-ui-md text-text-muted">{children}</p>}
    </div>
  );
}

/** The app's own mark on a soft disc (the start screen's head): the horizon, the half sun and its two lines. */
function MarkHero() {
  return (
    <span aria-hidden="true" data-testid="sign-in-mark" className="flex h-30 w-40 items-center justify-center">
      <span className="flex size-25 items-center justify-center rounded-full bg-text/5 text-text">
        <AftermathMark className="w-14" />
      </span>
    </span>
  );
}

/** "Check your email": the envelope on its soft disc. */
function MailHero() {
  return (
    <span aria-hidden="true" className="flex h-30 w-40 items-center justify-center">
      <span className="flex size-25 items-center justify-center rounded-full bg-text/5 text-text">
        <Icon name="mail" size="auto" weight="duotone" className="size-12" />
      </span>
    </span>
  );
}

/** The invite: the organization, who invited them, a line about it, a few members. */
function InviteCard({ invite }: { readonly invite: SignInInvite }) {
  return (
    <div data-testid="sign-in-invite" className="mb-2 flex w-full items-center gap-3 rounded-xl bg-surface px-3.5 py-3 text-left ring-1 ring-sidebar-line ring-inset">
      <AccountAvatar name={invite.team} seed={invite.team} className="size-9 rounded-lg text-ui-base" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-md font-semibold text-text">{inviteLine(invite)}</span>
        {invite.detail === null ? null : <span className="truncate text-ui-sm text-text-muted">{invite.detail}</span>}
      </span>
      {invite.members.length === 0 ? null : (
        <span aria-hidden="true" className="flex -space-x-2">
          {invite.members.slice(0, 3).map((name) => (
            <AccountAvatar key={name} name={name} seed={name} className="size-5 text-ui-xs ring-2 ring-surface" />
          ))}
        </span>
      )}
    </div>
  );
}

/** A status line on a soft fill (waiting for the browser or the link; why it stopped). */
function StatusBox({ tone, children, ...props }: { readonly tone: "muted" | "danger"; readonly children: ReactNode; readonly "data-testid"?: string }) {
  return (
    <div
      {...props}
      role="status"
      className={cn(
        "flex min-h-9 w-full items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-ui-sm",
        tone === "danger" ? "bg-status-danger-bg text-status-danger" : "bg-s3-fill text-text-muted",
      )}
    >
      {children}
    </div>
  );
}

export interface SignInPanelProps {
  readonly screen: SignInScreen;
  readonly options: Pick<SignInOptions, "providers">;
  /** The invite that brought the person here; `null` for a plain sign-in. */
  readonly invite: SignInInvite | null;
  readonly state: AuthState;
  readonly attempt: AuthAttemptState["status"];
  /** The way in this window started last (`null`: none yet): which one is waiting on the browser. */
  readonly started: AccountProvider | null;
  readonly busy: boolean;
  /** Why the newest start failed (copy), if it did. */
  readonly failed: string | null;
  readonly draft: string;
  readonly draftInvalid: boolean;
  /** Seconds before a link can be sent again (0: now). */
  readonly resendIn: number;
  readonly onProvider: (provider: Exclude<AccountProvider, "email">) => void;
  readonly onDraft: (value: string) => void;
  readonly onSend: () => void;
  readonly onBack: () => void;
  readonly onResend: () => void;
  readonly onCancel: () => void;
  /** Opens the Mail app; absent where the app cannot (a browser). */
  readonly onOpenMail?: () => void;
  /** "Skip for now"; absent where the frame has its own (onboarding's footer). The note shows either way. */
  readonly onSkip?: () => void;
  /** The invite's "Not you? Sign in with another account". */
  readonly onOtherAccount?: () => void;
}

/** The screens as drawn (no state of their own): `SignInScreens` wires them to the server. */
export function SignInPanel(props: SignInPanelProps) {
  const { screen, options, invite, state, attempt, started, busy, failed } = props;
  if (state.signedIn) {
    return (
      <SectionGroup data-testid="sign-in-screen" data-screen="signed-in">
        <ListItem
          className="rounded-none px-4 py-3"
          icon={<AccountAvatar name={state.name ?? state.email ?? "?"} seed={state.email ?? ""} className="size-8 text-ui-xs" />}
          title={
            <span data-testid="onboarding-sign-in-state" data-signed-in="true" className="font-medium">
              {`${state.name ?? ""} · ${state.email ?? ""}`}
            </span>
          }
          trailing={
            <StatusBadge tone="success" dot>
              {COPY_SIGNED_IN}
            </StatusBadge>
          }
        />
      </SectionGroup>
    );
  }

  const pending = attempt === "pending";
  if (screen.kind === "check") {
    const check = checkState(attempt);
    return (
      <div data-testid="sign-in-screen" data-screen="check" className="mx-auto flex w-85 max-w-full flex-col items-stretch gap-3 text-center">
        <span className="flex justify-center">
          <MailHero />
        </span>
        <ScreenHead title={COPY_CHECK_TITLE}>
          We asked for a sign-in link to{" "}
          <span data-testid="sign-in-check-email" className="text-text">
            {screen.email}
          </span>
          . {COPY_CHECK_NOTE}
        </ScreenHead>
        {check === "expired" ? (
          <StatusBox tone="danger" data-testid="sign-in-check-expired">
            {COPY_CHECK_EXPIRED}
          </StatusBox>
        ) : check === "refused" ? (
          <StatusBox tone="danger" data-testid="sign-in-check-refused">
            {COPY_REFUSED}
          </StatusBox>
        ) : pending ? (
          <span role="status" data-testid="sign-in-check-waiting" className="flex h-6.5 items-center gap-1 self-center rounded-sm bg-s3-fill px-2.5 text-ui-xs font-medium text-text-muted">
            <Spinner className="size-3" />
            {COPY_CHECK_WAITING}
          </span>
        ) : null}
        {failed === null ? null : (
          <StatusBox tone="danger" data-testid="sign-in-start-failed">
            {failed}
          </StatusBox>
        )}
        <div className="flex w-full gap-2">
          {props.onOpenMail === undefined ? null : (
            <Button data-testid="sign-in-open-mail" variant="secondary" className={cn(TALL, SOLID, "flex-1")} onClick={props.onOpenMail}>
              {COPY_OPEN_MAIL}
            </Button>
          )}
          <Button data-testid="sign-in-resend" variant="secondary" className={cn(TALL, LINE, "flex-1")} disabled={busy || props.resendIn > 0} onClick={props.onResend}>
            {resendLabel(props.resendIn)}
          </Button>
        </div>
        <span data-testid="sign-in-check-browser" className="text-ui-sm text-text-muted">
          {COPY_CHECK_BROWSER}
        </span>
        <Button data-testid="sign-in-other-email" variant="quiet" size="compact" className="self-center" onClick={props.onBack}>
          {COPY_OTHER_EMAIL}
        </Button>
      </div>
    );
  }

  const copy = startCopy(invite);
  const web = webProviders(options);
  const message = failed ?? (attempt === "expired" ? COPY_DIDNT_FINISH : attempt === "refused" ? COPY_REFUSED : null);
  return (
    <div
      data-testid="sign-in-screen"
      data-screen="start"
      data-invite={invite === null ? undefined : "true"}
      className="mx-auto flex w-85 max-w-full flex-col items-stretch gap-3 text-center"
    >
      {invite === null ? (
        <span className="flex justify-center">
          <MarkHero />
        </span>
      ) : (
        <InviteCard invite={invite} />
      )}
      {/* The start screen's headline stands alone (SignInSlack.dc.html); an invite says which address. */}
      <ScreenHead title={copy.title}>{invite === null ? undefined : copy.description}</ScreenHead>
      <div className="mt-1.5 flex w-full flex-col gap-3">
        {web.map((provider) => (
          <Button
            key={provider}
            data-testid={`sign-in-${provider}`}
            variant="secondary"
            className={cn(TALL, provider === "apple" ? SOLID : LINE)}
            disabled={busy || pending}
            onClick={() => props.onProvider(provider)}
          >
            {pending && started === provider ? (
              <Spinner />
            ) : provider === "apple" ? (
              <BrandLogo id="apple" size="auto" className="size-4.5" />
            ) : (
              <BrandLogo id="google" size="auto" className="size-4" />
            )}
            {PROVIDER_LABEL[provider]}
          </Button>
        ))}
        {emailOffered(options) ? (
          <form
            className="flex flex-col gap-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              props.onSend();
            }}
          >
            {web.length === 0 ? null : (
              <div aria-hidden="true" className="flex items-center gap-2.5 text-ui-sm text-text-muted">
                <span className="h-px flex-1 bg-sidebar-line" />
                {COPY_OR}
                <span className="h-px flex-1 bg-sidebar-line" />
              </div>
            )}
            <Input
              data-testid="sign-in-email-input"
              type="email"
              autoComplete="email"
              maxLength={254}
              aria-label={COPY_EMAIL_LABEL}
              placeholder={COPY_EMAIL_PLACEHOLDER}
              value={props.draft}
              disabled={busy || pending}
              aria-invalid={props.draftInvalid ? true : undefined}
              className="h-10 rounded-card border-0 bg-surface px-3 text-ui-md shadow-none ring-1 ring-sidebar-line ring-inset md:text-ui-md"
              onChange={(event) => props.onDraft(event.target.value)}
            />
            {props.draftInvalid ? (
              <p data-testid="sign-in-email-invalid" className="text-left text-ui-sm text-status-danger">
                {COPY_EMAIL_INVALID}
              </p>
            ) : null}
            <Button data-testid="sign-in-email" type="submit" variant="secondary" className={cn(TALL, LINE)} disabled={busy || pending}>
              {pending && started === "email" ? <Spinner /> : null}
              {COPY_EMAIL}
            </Button>
          </form>
        ) : null}
      </div>
      {pending ? (
        <StatusBox tone="muted" data-testid="onboarding-sign-in-pending">
          <Spinner className="size-3.5" />
          {COPY_WAITING}
          <Button data-testid="onboarding-sign-in-cancel" variant="ghost" size="xs" className="ml-auto" onClick={props.onCancel}>
            {COPY_CANCEL}
          </Button>
        </StatusBox>
      ) : message === null ? null : (
        <StatusBox tone="danger" data-testid="onboarding-sign-in-failed">
          {message}
        </StatusBox>
      )}
      {invite === null ? (
        <div className="mt-1.5 flex flex-col items-center gap-1">
          {props.onSkip === undefined ? null : (
            <Button data-testid="sign-in-skip" variant="quiet" size="compact" onClick={props.onSkip}>
              {COPY_SKIP}
            </Button>
          )}
          <span data-testid="sign-in-skip-note" className="text-ui-xs text-text-muted">
            {SKIP_NOTE}
          </span>
        </div>
      ) : (
        <span className="text-ui-sm text-text-muted">
          {COPY_NOT_YOU}{" "}
          <button data-testid="sign-in-other-account" type="button" className="text-text hover:underline" onClick={props.onOtherAccount}>
            {COPY_OTHER_ACCOUNT}
          </button>
        </span>
      )}
    </div>
  );
}

/**
 * The sign-in screens, live: the server's sign-in state, the build's ways in, and an invite when
 * one brought the person here. The start screen opens again on sign-out.
 */
export function SignInScreens({
  options,
  invite = null,
  onSkip,
}: {
  readonly options: SignInOptions;
  readonly invite?: SignInInvite | null;
  readonly onSkip?: () => void;
}) {
  const { state, attempt } = useSignIn();
  const [screen, setScreen] = useState<SignInScreen>({ kind: "start" });
  const [started, setStarted] = useState<AccountProvider | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // "Not you?": the invite steps aside and the address starts empty.
  const [ownInvite, setOwnInvite] = useState(true);
  const shownInvite = ownInvite ? invite : null;
  const [draft, setDraft] = useState(invite?.email ?? "");
  const [draftInvalid, setDraftInvalid] = useState(false);
  // When links went to each address (ms): Resend waits as long as the Worker's limit asks.
  const [sent, setSent] = useState<Readonly<Record<string, readonly number[]>>>({});
  const [now, setNow] = useState(() => Date.now());
  const waitFor = (email: string, at: number) => nextLinkIn(sent[email.toLowerCase()] ?? [], at);
  const resendIn = screen.kind === "check" ? waitFor(screen.email, now) : 0;

  useEffect(() => {
    if (!state.signedIn) return;
    setScreen({ kind: "start" });
    setStarted(null);
  }, [state.signedIn]);
  // The resend countdown ticks only while it runs.
  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resendIn > 0]);

  const start = (provider: AccountProvider, email?: string): Promise<boolean> => {
    setBusy(true);
    setFailed(null);
    setStarted(provider);
    return startAuth("account", "sign-in", { provider, ...(email === undefined ? {} : { email }) })
      .then((why) => {
        setFailed(why);
        return why === null;
      })
      .finally(() => setBusy(false));
  };
  const sendLink = (email: string) => {
    const wait = waitFor(email, Date.now());
    // Back on the start screen with an address the Worker would refuse now: say so, send nothing.
    if (wait > 0) return setFailed(COPY_TOO_SOON(clock(wait)));
    void start("email", email).then((ok) => {
      if (!ok) return;
      const at = Date.now();
      const key = email.toLowerCase();
      setSent((s) => ({ ...s, [key]: [...(s[key] ?? []).filter((t) => at - t < LINK_WINDOW_S * 1000), at] }));
      setNow(at);
      setScreen({ kind: "check", email });
    });
  };
  const send = () => {
    const email = emailToSend(draft);
    setDraftInvalid(email === null);
    if (email !== null) sendLink(email);
  };
  const cancel = () => void call((c) => c.AuthCancel({}));
  const back = () => {
    // Leaving "Check your email" ends the link's attempt: a link opened later binds nothing.
    if (attempt === "pending" && started === "email") cancel();
    setFailed(null);
    setDraftInvalid(false);
    setScreen({ kind: "start" });
  };
  const openMail = window.aftermathShell?.openMailApp;

  return (
    <SignInPanel
      screen={screen}
      options={options}
      invite={shownInvite}
      state={state}
      attempt={attempt}
      started={started}
      busy={busy}
      failed={failed}
      draft={draft}
      draftInvalid={draftInvalid}
      resendIn={resendIn}
      onProvider={(provider) => void start(provider)}
      onDraft={(value) => {
        setDraft(value);
        if (draftInvalid) setDraftInvalid(false);
      }}
      onSend={send}
      onBack={back}
      onResend={() => screen.kind === "check" && sendLink(screen.email)}
      onCancel={cancel}
      {...(openMail === undefined ? {} : { onOpenMail: () => void openMail() })}
      {...(onSkip === undefined ? {} : { onSkip })}
      onOtherAccount={() => {
        setOwnInvite(false);
        setDraft("");
      }}
    />
  );
}
