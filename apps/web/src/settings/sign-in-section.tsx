import { type AuthAttemptState, type AuthState, GOOGLE_CLIENT_FIELD_MAX, type PasskeyInfo, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Input } from "@/components/ui/input";
import { ActionButton, Row, Section } from "./controls";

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
const ACCOUNT_LABEL = "Account";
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
  return (
    <>
      <Row label={ACCOUNT_LABEL}>
        <span data-testid="sign-in-account" data-signed-in={state.signedIn ? "true" : "false"} className="truncate text-xs text-text-muted">
          {who}
        </span>
      </Row>
      <div className="flex items-center justify-end gap-2 px-4 pb-3">
        {pending ? (
          <span data-testid="sign-in-pending" className="mr-auto text-xs text-text-muted">
            {purpose === "add-passkey" ? COPY_ADDING_PASSKEY : purpose === "link-google" ? COPY_LINKING_GOOGLE : COPY_PENDING}
          </span>
        ) : failedCopy !== null && !state.signedIn ? (
          <span data-testid="sign-in-failed" className="mr-auto text-xs text-danger">
            {failedCopy}
          </span>
        ) : startFailed !== null ? (
          <span data-testid="sign-in-start-failed" className="mr-auto text-xs text-danger">
            {startFailed}
          </span>
        ) : null}
        {pending ? (
          <ActionButton testId="sign-in-cancel" onClick={cancel}>
            {COPY_CANCEL}
          </ActionButton>
        ) : state.signedIn ? (
          <>
            {canLinkGoogle ? (
              <ActionButton testId="link-google" disabled={busy} onClick={linkGoogle}>
                {COPY_LINK_GOOGLE}
              </ActionButton>
            ) : null}
            <ActionButton testId="add-passkey" disabled={busy} onClick={addPasskey}>
              {COPY_ADD_PASSKEY}
            </ActionButton>
            <ActionButton testId="sign-out" danger onClick={signOut}>
              {COPY_SIGN_OUT}
            </ActionButton>
          </>
        ) : (
          <>
            {googleReady ? (
              <ActionButton testId="sign-in-google" disabled={busy} onClick={signIn}>
                {COPY_SIGN_IN_GOOGLE}
              </ActionButton>
            ) : null}
            {passkeySignIn ? (
              <ActionButton testId="sign-in-passkey" disabled={busy} onClick={signInPasskey}>
                {COPY_SIGN_IN_PASSKEY}
              </ActionButton>
            ) : null}
          </>
        )}
      </div>
      {state.signedIn && passkeys.length > 0 ? (
        <>
          <Row label={COPY_PASSKEYS} />
          {passkeys.map((p) => (
            <div key={p.id} data-testid="passkey-row" data-credential={p.credentialId} className="flex items-center justify-between gap-2 px-4 pb-2">
              <span className="truncate text-xs text-text-muted">
                {COPY_PASSKEY}
                {p.createdAt === null ? "" : ` · ${COPY_PASSKEY_ADDED_ON} ${new Date(p.createdAt).toLocaleDateString()}`}
              </span>
              <ActionButton testId="passkey-delete" danger onClick={() => deletePasskey(p.id)}>
                {COPY_DELETE}
              </ActionButton>
            </div>
          ))}
          {deleteFailed !== null ? (
            <div className="px-4 pb-3">
              <span data-testid="passkey-delete-refused" className="text-xs text-danger">
                {deleteFailed}
              </span>
            </div>
          ) : null}
        </>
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
  return (
    <Section testId="settings-sign-in" title={TITLE} note={NOTE}>
      {shell === undefined ? (
        <Row label={COPY_UNAVAILABLE} />
      ) : (
        <>
          <AccountRows googleReady={configured === true} />
          <Row label="Google">
            <span
              data-testid="google-client-status"
              data-configured={configured === true ? "true" : "false"}
              className="text-xs text-text-muted"
            >
              {configured === true ? COPY_CONFIGURED : COPY_NOT_CONFIGURED}
            </span>
          </Row>
          <div className="flex flex-col gap-2 px-4 py-3">
            <Input
              data-testid="google-client-id"
              aria-label={LABEL_ID}
              placeholder={LABEL_ID}
              autoComplete="off"
              spellCheck={false}
              maxLength={GOOGLE_CLIENT_FIELD_MAX}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
            <Input
              data-testid="google-client-secret"
              aria-label={LABEL_SECRET}
              placeholder={LABEL_SECRET}
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={GOOGLE_CLIENT_FIELD_MAX}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              {failed ? <span className="mr-auto text-xs text-danger">{COPY_SAVE_FAILED}</span> : null}
              <ActionButton
                testId="google-client-clear"
                danger
                disabled={busy || configured !== true}
                onClick={() => apply(null)}
              >
                Clear
              </ActionButton>
              <ActionButton
                testId="google-client-save"
                disabled={!canSave}
                onClick={() => apply({ clientId: clientId.trim(), clientSecret: clientSecret.trim() })}
              >
                Save
              </ActionButton>
            </div>
          </div>
        </>
      )}
    </Section>
  );
}
