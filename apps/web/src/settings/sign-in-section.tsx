import { type AuthAttemptState, type AuthState, GOOGLE_CLIENT_FIELD_MAX, type PasskeyInfo, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Field, SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "./row-note";

const TITLE = "Sign-in";
const NOTE =
  "Your Google OAuth client (a Desktop app client from Google Cloud). It is kept in the macOS Keychain, never in Aftermath's data.";
const COPY_CONFIGURED = "Google sign-in is set up";
const COPY_NOT_CONFIGURED = "Google sign-in is not set up";
const COPY_SAVE_FAILED = "Could not save the client. Try again.";
const COPY_UNAVAILABLE = "Available in the Aftermath app only.";
const LABEL_ID = "Client ID";
const COPY_NOT_SIGNED_IN = "Not signed in";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const COPY_SIGN_IN_PASSKEY = "Sign in with a passkey";
const COPY_ADD_PASSKEY = "Add a passkey";
const COPY_ADDING_PASSKEY = "Adding a passkey in your browser…";
const COPY_LINK_GOOGLE = "Link Google";
const COPY_LINKING_GOOGLE = "Linking Google in your browser…";
const COPY_PASSKEYS = "Passkeys";
const COPY_PASSKEY = "Passkey";
const COPY_PASSKEY_ADDED_ON = "added";
const COPY_DELETE = "Delete";
const COPY_LAST_CREDENTIAL = "This is your only way to sign in. Add another passkey or link Google first.";
const COPY_DELETE_FAILED = "Could not delete the passkey. Try again.";
const NO_OPTIONS: SignInOptions = { google: false, ownerExists: false, accountHasGoogle: false };
const COPY_SIGN_OUT = "Sign out";
const COPY_CANCEL = "Cancel";
const COPY_PENDING = "Signing in in your browser…";
const COPY_DIDNT_FINISH = "Sign-in didn't finish";
const COPY_REFUSED = "Only this Mac's owner can sign in here";
const COPY_START_FAILED = "Could not start sign-in. Try again.";
const COPY_LOCALHOST_TAKEN = "Another app is using Aftermath's sign-in address. Quit Aftermath and open it again.";
const COPY_SIGNED_IN = "Signed in";
const COPY_SIGNED_OUT = "Signed out";
const COPY_SIGNED_OUT_HINT = "Sign in to turn on remote access and pair devices.";
const METHOD_LABEL: Readonly<Record<string, string>> = { google: "with Google", passkey: "with a passkey" };
const COPY_NO_PASSKEYS = "No passkeys yet.";
const SIGNED_OUT: AuthState = { signedIn: false, name: null, email: null, method: null };

/**
 * Who is signed in (`AuthState`) and the newest attempt (`AuthAttempt`): both pushed by the server,
 * re-subscribed on every reconnect. Neither ever carries a token.
 */
function useSignIn(): { state: AuthState; attempt: AuthAttemptState["status"] } {
  const [state, setState] = useState<AuthState>(SIGNED_OUT);
  const [attempt, setAttempt] = useState<AuthAttemptState["status"]>("idle");
  useEffect(
    () =>
      onConnected((client) =>
        Effect.all(
          [
            Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => setState(next))),
            Stream.runForEach(client.AuthAttempt({}), (next) => Effect.sync(() => setAttempt(next.status))),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    [],
  );
  return { state, attempt };
}

/**
 * The account line and its actions: `Sign in with Google` and `Sign in with a passkey` (signed out;
 * with no owner yet the passkey page signs up), Cancel (pending), `Add a passkey` and `Sign out`
 * (signed in).
 */
function AccountRows({ googleReady }: { readonly googleReady: boolean }) {
  const shell = window.aftermathShell;
  const { state, attempt } = useSignIn();
  const [startFailed, setStartFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [purpose, setPurpose] = useState<"sign-in" | "add-passkey" | "link-google">("sign-in");
  const [options, setOptions] = useState<SignInOptions>(NO_OPTIONS);
  const [passkeys, setPasskeys] = useState<readonly PasskeyInfo[]>([]);
  const [deleteFailed, setDeleteFailed] = useState<string | null>(null);

  // Who owns this Mac, whether the account has Google, and its passkeys: read again on every sign-in,
  // sign-out and attempt change (an added passkey or a linked Google account ends its attempt).
  const refresh = () => {
    void call((c) => c.GetSignInOptions({})).then((r) => r.ok && setOptions(r.value));
    void call((c) => c.ListPasskeys({})).then((r) => r.ok && setPasskeys(r.value));
  };
  useEffect(refresh, [state.signedIn, state.method, attempt, googleReady]);

  const deletePasskey = (id: string) => {
    setDeleteFailed(null);
    void call((c) => c.DeletePasskey({ id })).then((r) => {
      if (!r.ok) {
        const last = (r.error as { reason?: unknown }).reason === "last-credential";
        setDeleteFailed(last ? COPY_LAST_CREDENTIAL : COPY_DELETE_FAILED);
      }
      refresh();
    });
  };

  const start = (method: "google" | "passkey", purpose: "sign-in" | "add-passkey" | "link-google") => {
    setBusy(true);
    setStartFailed(null);
    setPurpose(purpose);
    void call((c) => c.AuthStart({ method, purpose }))
      .then(async (r) => {
        if (!r.ok || shell?.openAuthUrl === undefined) {
          const taken = !r.ok && (r.error as { reason?: unknown }).reason === "localhost-taken";
          setStartFailed(taken ? COPY_LOCALHOST_TAKEN : COPY_START_FAILED);
          return;
        }
        const opened = await shell.openAuthUrl(r.value.url).catch(() => false);
        if (!opened) {
          setStartFailed(COPY_START_FAILED);
          void call((c) => c.AuthCancel({}));
        }
      })
      .finally(() => setBusy(false));
  };
  const signIn = () => start("google", "sign-in");
  const signInPasskey = () => start("passkey", "sign-in");
  const addPasskey = () => start("passkey", "add-passkey");
  const linkGoogle = () => start("google", "link-google");
  // Passkey-first sign-up only while Google is not set up (spec Goal 1); with an owner, always.
  const passkeySignIn = options.ownerExists || !googleReady;
  const canLinkGoogle = state.signedIn && googleReady && options.ownerExists && !options.accountHasGoogle;
  const cancel = () => void call((c) => c.AuthCancel({}));
  const signOut = () => void call((c) => c.SignOut({}));

  const who = state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : COPY_NOT_SIGNED_IN;
  const pending = attempt === "pending";
  const failedCopy = attempt === "expired" ? COPY_DIDNT_FINISH : attempt === "refused" ? COPY_REFUSED : null;
  const message = pending ? (
    <span data-testid="sign-in-pending">
      {purpose === "add-passkey" ? COPY_ADDING_PASSKEY : purpose === "link-google" ? COPY_LINKING_GOOGLE : COPY_PENDING}
    </span>
  ) : failedCopy !== null && !state.signedIn ? (
    <span data-testid="sign-in-failed" className="text-status-danger">
      {failedCopy}
    </span>
  ) : startFailed !== null ? (
    <span data-testid="sign-in-start-failed" className="text-status-danger">
      {startFailed}
    </span>
  ) : null;
  const method = state.method === null ? undefined : METHOD_LABEL[state.method];
  return (
    <>
      <ListItem
        className="rounded-none px-4 py-3"
        icon={
          state.signedIn ? (
            <AccountAvatar name={state.name ?? state.email ?? "?"} seed={state.email ?? ""} className="size-8 text-ui-xs" />
          ) : (
            <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full bg-surface-2 text-text-muted">
              <Icon name="account" size="md" />
            </span>
          )
        }
        title={
          <span data-testid="sign-in-account" data-signed-in={state.signedIn ? "true" : "false"} className="font-medium">
            {who}
          </span>
        }
        meta={state.signedIn ? (method === undefined ? COPY_SIGNED_IN : `${COPY_SIGNED_IN} ${method}`) : COPY_SIGNED_OUT_HINT}
        trailing={
          <StatusBadge tone={pending ? "running" : state.signedIn ? "success" : "neutral"} dot>
            {pending ? "Waiting" : state.signedIn ? COPY_SIGNED_IN : COPY_SIGNED_OUT}
          </StatusBadge>
        }
      />
      <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-2.5">
        {message === null ? null : <span className="mr-auto text-ui-sm text-text-muted">{message}</span>}
        {pending ? (
          <Button data-testid="sign-in-cancel" variant="secondary" size="sm" onClick={cancel}>
            {COPY_CANCEL}
          </Button>
        ) : state.signedIn ? (
          <>
            {canLinkGoogle ? (
              <Button data-testid="link-google" variant="secondary" size="sm" disabled={busy} onClick={linkGoogle}>
                {COPY_LINK_GOOGLE}
              </Button>
            ) : null}
            <Button data-testid="sign-out" variant="danger" size="sm" onClick={signOut}>
              {COPY_SIGN_OUT}
            </Button>
          </>
        ) : (
          <>
            {googleReady ? (
              <Button data-testid="sign-in-google" variant={passkeySignIn ? "secondary" : "default"} size="sm" disabled={busy} onClick={signIn}>
                {COPY_SIGN_IN_GOOGLE}
              </Button>
            ) : null}
            {passkeySignIn ? (
              <Button data-testid="sign-in-passkey" variant="default" size="sm" disabled={busy} onClick={signInPasskey}>
                {COPY_SIGN_IN_PASSKEY}
              </Button>
            ) : null}
          </>
        )}
      </div>
      {state.signedIn ? (
        // A pending attempt (Link Google, Add a passkey) owns the flow: nothing starts another.
        <PasskeyList passkeys={passkeys} busy={busy || pending} onAdd={addPasskey} onDelete={deletePasskey} deleteFailed={deleteFailed} />
      ) : null}
    </>
  );
}

/** The signed-in account's passkeys, each deletable, and "Add a passkey". */
function PasskeyList({
  passkeys,
  busy,
  onAdd,
  onDelete,
  deleteFailed,
}: {
  readonly passkeys: readonly PasskeyInfo[];
  readonly busy: boolean;
  readonly onAdd: () => void;
  readonly onDelete: (id: string) => void;
  readonly deleteFailed: string | null;
}) {
  return (
    <>
      <SettingRow
        label={COPY_PASSKEYS}
        hint={passkeys.length === 0 ? COPY_NO_PASSKEYS : undefined}
        aside={
          <Button data-testid="add-passkey" variant="secondary" size="sm" disabled={busy} onClick={onAdd}>
            {COPY_ADD_PASSKEY}
          </Button>
        }
      />
      {passkeys.map((p) => (
        <ListItem
          key={p.id}
          data-testid="passkey-row"
          data-credential={p.credentialId}
          className="rounded-none px-4 py-2.5"
          icon={<Icon name="key" size="md" />}
          title={COPY_PASSKEY}
          meta={p.createdAt === null ? undefined : `${COPY_PASSKEY_ADDED_ON} ${new Date(p.createdAt).toLocaleDateString()}`}
          trailing={
            <Button data-testid="passkey-delete" variant="danger" size="sm" onClick={() => onDelete(p.id)}>
              {COPY_DELETE}
            </Button>
          }
        />
      ))}
      {deleteFailed !== null ? (
        <RowNote data-testid="passkey-delete-refused" tone="danger">
          {deleteFailed}
        </RowNote>
      ) : null}
    </>
  );
}
const LABEL_SECRET = "Client secret";

/**
 * Settings → Sign-in: the owner's Google OAuth client id and secret, saved through the desktop
 * main into the Keychain (`aftermathShell.setGoogleClient`). The page never reads the client back,
 * only whether one is saved, and empties the fields once saved.
 */
export function SignInSection() {
  const shell = window.aftermathShell;
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (shell === undefined) return;
    let live = true;
    shell.googleClientConfigured().then(
      (value) => live && setConfigured(value),
      () => live && setConfigured(false),
    );
    return () => {
      live = false;
    };
  }, [shell]);

  const apply = (next: { clientId: string; clientSecret: string } | null) => {
    if (shell === undefined) return;
    setBusy(true);
    setFailed(false);
    shell
      .setGoogleClient(next)
      .then(
        () => {
          setConfigured(next !== null);
          setClientId("");
          setClientSecret("");
        },
        () => setFailed(true),
      )
      .finally(() => setBusy(false));
  };

  const canSave = clientId.trim() !== "" && clientSecret.trim() !== "" && !busy;
  if (shell === undefined) {
    return (
      <Section data-testid="settings-sign-in" title={TITLE}>
        <RowNote>{COPY_UNAVAILABLE}</RowNote>
      </Section>
    );
  }
  return (
    <div data-testid="settings-sign-in" className="flex flex-col gap-6">
      <Section title={TITLE}>
        <AccountRows googleReady={configured === true} />
      </Section>
      <Section title="Google sign-in" description={NOTE}>
        <SettingRow
          label="Google client"
          aside={
            <StatusBadge
              data-testid="google-client-status"
              data-configured={configured === true ? "true" : "false"}
              tone={configured === true ? "success" : "neutral"}
            >
              {configured === true ? COPY_CONFIGURED : COPY_NOT_CONFIGURED}
            </StatusBadge>
          }
        />
        <div className="flex flex-col gap-3 px-4 py-3">
          <Field label={LABEL_ID}>
            <Input
              data-testid="google-client-id"
              placeholder="1234-abc.apps.googleusercontent.com"
              autoComplete="off"
              spellCheck={false}
              maxLength={GOOGLE_CLIENT_FIELD_MAX}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
          </Field>
          <Field label={LABEL_SECRET}>
            <Input
              data-testid="google-client-secret"
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={GOOGLE_CLIENT_FIELD_MAX}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
            />
          </Field>
          <div className="flex items-center justify-end gap-2">
            {failed ? (
              <span role="alert" className="mr-auto text-ui-sm text-status-danger">
                {COPY_SAVE_FAILED}
              </span>
            ) : null}
            <Button
              data-testid="google-client-clear"
              variant="danger"
              size="sm"
              disabled={busy || configured !== true}
              onClick={() => apply(null)}
            >
              Clear
            </Button>
            <Button
              data-testid="google-client-save"
              variant="secondary"
              size="sm"
              disabled={!canSave}
              onClick={() => apply({ clientId: clientId.trim(), clientSecret: clientSecret.trim() })}
            >
              Save
            </Button>
          </div>
        </div>
      </Section>
    </div>
  );
}
