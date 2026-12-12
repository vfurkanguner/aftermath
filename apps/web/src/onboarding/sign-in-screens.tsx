import type { AccountProvider, AuthAttemptState, AuthState, SignInOptions } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { call } from "@/data/connection";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import { checkState, emailOffered, emailToSend, type SignInInvite, type SignInScreen, startCopy, webProviders } from "./sign-in-model";

/*
 * The sign-in screens (UI v2 Goal 6; spec 2026-12-11, sign-in stays optional): start (Continue with
 * Apple, Continue with Google, Continue with email), the address for an email link, and "Check
 * your email"; an invite greets the person with who invited them and keeps the invited address.
 * The way picked goes to the auth Worker as its `provider` hint, so the browser opens straight on
 * Apple or Google, or the Worker sends the link at once. "Skip for now" is the frame's (onboarding's
 * footer); nothing here is required.
 */

const PROVIDER_LABEL: Readonly<Record<Exclude<AccountProvider, "email">, string>> = {
  apple: "Continue with Apple",
  google: "Continue with Google",
};
const COPY_EMAIL = "Continue with email";
const COPY_OR = "or";
const COPY_WAITING = "Finish signing in in your browser…";
const COPY_CANCEL = "Cancel";
const COPY_DIDNT_FINISH = "Sign-in didn't finish. Try again, or skip it for now.";
const COPY_REFUSED = "Only this Mac's owner can sign in here.";
const COPY_EMAIL_TITLE = "Sign in with email";
const COPY_EMAIL_DESCRIPTION = "We'll email you a link. Open it on this Mac to sign in; no password needed.";
const COPY_EMAIL_LABEL = "Email";
const COPY_EMAIL_PLACEHOLDER = "you@example.com";
const COPY_EMAIL_INVALID = "Enter an email address, like you@example.com.";
const COPY_SEND_LINK = "Send link";
const COPY_OTHER_WAY = "Use another way";
const COPY_CHECK_TITLE = "Check your email";
const COPY_CHECK_NOTE = "Open the link on this Mac to finish. It works once, for 10 minutes. Not there? Look in spam.";
const COPY_CHECK_EXPIRED = "The link expired before it was used. Send a new one.";
const COPY_RESEND = "Send again";
const COPY_OTHER_EMAIL = "Use a different email";
const COPY_SIGNED_IN = "Signed in";

/** The Google "G" in its own four colours (brand tokens, the same on every theme). */
export function GoogleLogo({ className }: { readonly className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className}>
      <path className="fill-brand-google-blue" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.2 3.5-8.8Z" />
      <path className="fill-brand-google-green" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3a7.2 7.2 0 0 1-10.8-3.8h-4v3.1A12 12 0 0 0 12 24Z" />
      <path className="fill-brand-google-yellow" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1Z" />
      <path className="fill-brand-google-red" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1C6.3 6.9 8.9 4.8 12 4.8Z" />
    </svg>
  );
}

/** A way in's mark: the Apple logo (monochrome, as Apple asks), Google's G, or the email glyph. */
function ProviderMark({ provider }: { readonly provider: AccountProvider }) {
  if (provider === "google") return <GoogleLogo className="size-4" />;
  return <Icon name={provider === "apple" ? "apple" : "mail"} size="sm" weight={provider === "apple" ? "fill" : "regular"} />;
}

/** A screen's head: its title and one line under it. */
function ScreenHead({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h3 data-testid="sign-in-screen-title" className="text-ui-lg font-semibold text-text">
        {title}
      </h3>
      <p className="text-ui-base text-text-muted">{children}</p>
    </div>
  );
}

/** A line under the actions: muted while waiting, danger when something did not work. */
function Note({ tone, children, ...props }: { readonly tone: "muted" | "danger"; readonly children: ReactNode; readonly "data-testid"?: string }) {
  return (
    <p {...props} className={tone === "danger" ? "text-ui-sm text-status-danger" : "flex items-center gap-2 text-ui-sm text-text-muted"}>
      {children}
    </p>
  );
}

export interface SignInPanelProps {
  readonly screen: SignInScreen;
  readonly options: Pick<SignInOptions, "providers">;
  readonly invite: SignInInvite | null;
  /** The start screen's own title and line (off where a frame already titles it, e.g. onboarding; an invite always shows it). */
  readonly startHead?: boolean;
  readonly state: AuthState;
  readonly attempt: AuthAttemptState["status"];
  /** The way in this window started last (`null`: none yet): which one is waiting on the browser. */
  readonly started: AccountProvider | null;
  readonly busy: boolean;
  /** Why the newest start failed (copy), if it did. */
  readonly failed: string | null;
  readonly draft: string;
  readonly draftInvalid: boolean;
  readonly onProvider: (provider: Exclude<AccountProvider, "email">) => void;
  readonly onEmail: () => void;
  readonly onDraft: (value: string) => void;
  readonly onSend: () => void;
  readonly onBack: () => void;
  readonly onResend: () => void;
  readonly onCancel: () => void;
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
      <div data-testid="sign-in-screen" data-screen="check" className="flex flex-col gap-6">
        <div className="flex items-start gap-4">
          <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-full bg-tint/15 text-tint">
            <Icon name="mail" size="md" />
          </span>
          <ScreenHead title={COPY_CHECK_TITLE}>
            We sent a sign-in link to{" "}
            <span data-testid="sign-in-check-email" className="font-medium text-text">
              {screen.email}
            </span>
            . {COPY_CHECK_NOTE}
          </ScreenHead>
        </div>
        {check === "waiting" && pending ? (
          <Note tone="muted" data-testid="sign-in-check-waiting">
            <Spinner className="size-3.5" />
            Waiting for the link…
          </Note>
        ) : check === "expired" ? (
          <Note tone="danger" data-testid="sign-in-check-expired">
            {COPY_CHECK_EXPIRED}
          </Note>
        ) : check === "refused" ? (
          <Note tone="danger" data-testid="sign-in-check-refused">
            {COPY_REFUSED}
          </Note>
        ) : null}
        {failed === null ? null : <Note tone="danger">{failed}</Note>}
        <div className="flex flex-wrap items-center gap-2">
          <Button data-testid="sign-in-other-email" variant="ghost" size="sm" className="mr-auto" onClick={props.onBack}>
            <Icon name="arrowLeft" size="sm" />
            {COPY_OTHER_EMAIL}
          </Button>
          <Button data-testid="sign-in-resend" variant="secondary" size="sm" disabled={busy} onClick={props.onResend}>
            <Icon name="send" size="sm" />
            {COPY_RESEND}
          </Button>
        </div>
      </div>
    );
  }

  if (screen.kind === "email") {
    return (
      <form
        data-testid="sign-in-screen"
        data-screen="email"
        className="flex flex-col gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          props.onSend();
        }}
      >
        <ScreenHead title={COPY_EMAIL_TITLE}>{COPY_EMAIL_DESCRIPTION}</ScreenHead>
        <Field label={COPY_EMAIL_LABEL} error={props.draftInvalid ? COPY_EMAIL_INVALID : undefined}>
          <Input
            data-testid="sign-in-email-input"
            type="email"
            autoComplete="email"
            autoFocus
            maxLength={254}
            placeholder={COPY_EMAIL_PLACEHOLDER}
            value={props.draft}
            aria-invalid={props.draftInvalid ? true : undefined}
            onChange={(event) => props.onDraft(event.target.value)}
          />
        </Field>
        {failed === null ? null : <Note tone="danger">{failed}</Note>}
        <div className="flex items-center gap-2">
          <Button data-testid="sign-in-other-way" type="button" variant="ghost" size="sm" className="mr-auto" onClick={props.onBack}>
            <Icon name="arrowLeft" size="sm" />
            {COPY_OTHER_WAY}
          </Button>
          <Button data-testid="sign-in-send-link" type="submit" variant="default" size="sm" disabled={busy}>
            {COPY_SEND_LINK}
          </Button>
        </div>
      </form>
    );
  }

  const copy = startCopy(invite);
  const web = webProviders(options);
  const message = failed ?? (attempt === "expired" ? COPY_DIDNT_FINISH : attempt === "refused" ? COPY_REFUSED : null);
  return (
    <div data-testid="sign-in-screen" data-screen="start" data-invite={invite === null ? undefined : "true"} className="flex flex-col gap-6">
      {props.startHead === false && invite === null ? null : <ScreenHead title={copy.title}>{copy.description}</ScreenHead>}
      <div className="flex flex-col gap-2">
        {web.map((provider) => (
          <Button
            key={provider}
            data-testid={`sign-in-${provider}`}
            variant="secondary"
            className="w-full"
            disabled={busy || pending}
            onClick={() => props.onProvider(provider)}
          >
            {pending && started === provider ? <Spinner /> : <ProviderMark provider={provider} />}
            {PROVIDER_LABEL[provider]}
          </Button>
        ))}
        {emailOffered(options) ? (
          <>
            {web.length === 0 ? null : (
              <div aria-hidden="true" className="flex items-center gap-3 text-ui-xs text-text-muted">
                <span className="h-px flex-1 bg-border" />
                {COPY_OR}
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
            <Button data-testid="sign-in-email" variant="secondary" className="w-full" disabled={busy || pending} onClick={props.onEmail}>
              <ProviderMark provider="email" />
              {COPY_EMAIL}
            </Button>
          </>
        ) : null}
      </div>
      {pending ? (
        <div className="flex items-center gap-2">
          <Note tone="muted" data-testid="onboarding-sign-in-pending">
            <Spinner className="size-3.5" />
            {COPY_WAITING}
          </Note>
          <Button data-testid="onboarding-sign-in-cancel" variant="ghost" size="sm" className="ml-auto" onClick={props.onCancel}>
            {COPY_CANCEL}
          </Button>
        </div>
      ) : message === null ? null : (
        <Note tone="danger" data-testid="onboarding-sign-in-failed">
          {message}
        </Note>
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
  startHead = true,
}: {
  readonly options: SignInOptions;
  readonly invite?: SignInInvite | null;
  readonly startHead?: boolean;
}) {
  const { state, attempt } = useSignIn();
  const [screen, setScreen] = useState<SignInScreen>({ kind: "start" });
  const [started, setStarted] = useState<AccountProvider | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [draft, setDraft] = useState(invite?.email ?? "");
  const [draftInvalid, setDraftInvalid] = useState(false);
  useEffect(() => {
    if (!state.signedIn) return;
    setScreen({ kind: "start" });
    setStarted(null);
  }, [state.signedIn]);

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
  const send = () => {
    const email = emailToSend(draft);
    setDraftInvalid(email === null);
    if (email === null) return;
    void start("email", email).then((ok) => ok && setScreen({ kind: "check", email }));
  };
  const cancel = () => void call((c) => c.AuthCancel({}));
  const back = () => {
    // Leaving the email screens ends a link's attempt: a link opened later binds nothing.
    if (attempt === "pending" && started === "email") cancel();
    setFailed(null);
    setDraftInvalid(false);
    setScreen(screen.kind === "check" ? { kind: "email" } : { kind: "start" });
  };

  return (
    <SignInPanel
      screen={screen}
      options={options}
      invite={invite}
      startHead={startHead}
      state={state}
      attempt={attempt}
      started={started}
      busy={busy}
      failed={failed}
      draft={draft}
      draftInvalid={draftInvalid}
      onProvider={(provider) => void start(provider)}
      onEmail={() => {
        setFailed(null);
        setScreen({ kind: "email" });
      }}
      onDraft={(value) => {
        setDraft(value);
        if (draftInvalid) setDraftInvalid(false);
      }}
      onSend={send}
      onBack={back}
      onResend={() => screen.kind === "check" && void start("email", screen.email)}
      onCancel={cancel}
    />
  );
}
