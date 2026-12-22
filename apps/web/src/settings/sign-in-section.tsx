import { type AccountProvider, type AuthAttemptState, type AuthMethod, type AuthPurpose, type AuthState, type PasskeyInfo, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "./row-note";
import { selectSettingsTab } from "./settings-store";

/*
 * Settings → Sign-in (spec 2026-12-11): who is signed in on this Mac and how. With an auth Worker in
 * this build, "Sign in" goes to the Aftermath account (Apple, Google or an email link, chosen on the
 * Worker's own page); without one, account sign-in is not shown at all. Passkeys stay local. No
 * sign-in credential is ever typed here: they live only as the Worker's secrets.
 */

const TITLE = "Sign-in";
const DESCRIPTION = "Your Aftermath account links your Macs and devices";
const COPY_DEVICES = "Devices";
const COPY_DEVICES_HINT = "Phones and Macs paired with this Mac, and who can reach it.";
const COPY_OPEN_DEVICES = "Manage devices";
const COPY_UNAVAILABLE = "Available in the Aftermath app only.";
const COPY_NOT_SIGNED_IN = "Not signed in";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const COPY_SIGN_IN_ACCOUNT_HINT = "Sign in with your Aftermath account: Apple, Google or an email link, in your browser.";
const COPY_SIGN_IN_PASSKEY = "Sign in with a passkey";
const COPY_ADD_PASSKEY = "Add a passkey";
const COPY_ADDING_PASSKEY = "Adding a passkey in your browser…";
const COPY_LINK_ACCOUNT = "Connect Aftermath account";
const COPY_LINKING_ACCOUNT = "Connecting your Aftermath account in your browser…";
const COPY_CONNECTED = "Connected to your Aftermath account: your iPhone can sign in with it and connect to this Mac.";
const COPY_NOT_CONNECTED = "Not connected to your Aftermath account. Sign out and sign in again to connect it.";
const START_FAILURE_COPY: Readonly<Record<string, string>> = {
  "localhost-taken": "Another app is using Aftermath's sign-in address. Quit Aftermath and open it again.",
  "account-not-set-up": "Account sign-in is not available in this build.",
};
const COPY_PASSKEYS = "Passkeys";
const COPY_PASSKEY = "Passkey";
const COPY_PASSKEY_ADDED_ON = "added";
const COPY_DELETE = "Delete";
const COPY_LAST_CREDENTIAL = "This is your only way to sign in. Add another passkey, or connect your Aftermath account first.";
const COPY_DELETE_FAILED = "Could not delete the passkey. Try again.";
const NO_OPTIONS: SignInOptions = { account: false, ownerExists: false, accountLinked: false, accountConnected: false };
const COPY_SIGN_OUT = "Sign out";
const COPY_CANCEL = "Cancel";
const COPY_PENDING = "Signing in in your browser…";
const COPY_DIDNT_FINISH = "Sign-in didn't finish";
const COPY_REFUSED = "Only this Mac's owner can sign in here";
const COPY_START_FAILED = "Could not start sign-in. Try again.";
const COPY_SIGNED_IN = "Signed in";
const COPY_SIGNED_OUT = "Signed out";
const COPY_SIGNED_OUT_HINT = "Sign in to turn on remote access and pair devices.";
const METHOD_LABEL: Readonly<Record<AuthMethod, string>> = {
  account: "with your Aftermath account",
  passkey: "with a passkey",
};
const COPY_NO_PASSKEYS = "No passkeys yet.";
const SIGNED_OUT: AuthState = { signedIn: false, name: null, email: null, method: null };

/**
 * Who is signed in (`AuthState`) and the newest attempt (`AuthAttempt`): both pushed by the server,
 * re-subscribed on every reconnect. Neither ever carries a token.
 */
export function useSignIn(): { state: AuthState; attempt: AuthAttemptState["status"]; loaded: boolean } {
  const [state, setState] = useState<AuthState>(SIGNED_OUT);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState<AuthAttemptState["status"]>("idle");
  useEffect(
    () =>
      onConnected((client) =>
        Effect.all(
          [
            Stream.runForEach(client.AuthState({}), (next) =>
              Effect.sync(() => {
                setState(next);
                setLoaded(true);
              }),
            ),
            Stream.runForEach(client.AuthAttempt({}), (next) => Effect.sync(() => setAttempt(next.status))),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    [],
  );
  return { state, attempt, loaded };
}

/**
 * Starts a sign-in attempt and opens its page in the system browser. Resolves to why it could not
 * start (copy to show), or `null` once the browser has it; the attempt then runs on the server
 * (`AuthAttempt`), and a page that would not open cancels it.
 */
export async function startAuth(
  method: AuthMethod,
  purpose: AuthPurpose,
  hint?: { readonly provider: AccountProvider; readonly email?: string },
): Promise<string | null> {
  const shell = window.aftermathShell;
  const r = await call((c) =>
    c.AuthStart({ method, purpose, ...(hint === undefined ? {} : { provider: hint.provider, ...(hint.email === undefined ? {} : { email: hint.email }) }) }),
  );
  if (!r.ok || shell?.openAuthUrl === undefined) {
    const reason = r.ok ? undefined : (r.error as { reason?: unknown }).reason;
    return (typeof reason === "string" ? START_FAILURE_COPY[reason] : undefined) ?? COPY_START_FAILED;
  }
  const opened = await shell.openAuthUrl(r.value.url).catch(() => false);
  if (opened) return null;
  void call((c) => c.AuthCancel({}));
  return COPY_START_FAILED;
}

/**
 * The account line and its actions: `Sign in` (the Aftermath account, when this build has an auth
 * Worker) and `Sign in with a passkey` (signed out; with no owner and no Worker the passkey page
 * signs up), Cancel (pending), `Connect Aftermath account`, `Add a passkey` and `Sign out` (signed in).
 */
function AccountRows() {
  const { state, attempt } = useSignIn();
  const [startFailed, setStartFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [purpose, setPurpose] = useState<AuthPurpose>("sign-in");
  const [options, setOptions] = useState<SignInOptions>(NO_OPTIONS);
  const [passkeys, setPasskeys] = useState<readonly PasskeyInfo[]>([]);
  const [deleteFailed, setDeleteFailed] = useState<string | null>(null);

  // Who owns this Mac, whether its Worker account is connected, and its passkeys: read again on
  // every sign-in, sign-out and attempt change (an added passkey or a connected account ends its attempt).
  const refresh = () => {
    void call((c) => c.GetSignInOptions({})).then((r) => r.ok && setOptions(r.value));
    void call((c) => c.ListPasskeys({})).then((r) => r.ok && setPasskeys(r.value));
  };
  useEffect(refresh, [state.signedIn, state.method, attempt]);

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

  const start = (method: AuthMethod, purpose: AuthPurpose) => {
    setBusy(true);
    setStartFailed(null);
    setPurpose(purpose);
    void startAuth(method, purpose)
      .then(setStartFailed)
      .finally(() => setBusy(false));
  };
  const signIn = () => start("account", "sign-in");
  const signInPasskey = () => start("passkey", "sign-in");
  const addPasskey = () => start("passkey", "add-passkey");
  const linkAccount = () => start("account", "link-account");
  // Passkey-first sign-up only without account sign-in (spec Goal 1); with an owner, always.
  const passkeySignIn = options.ownerExists || !options.account;
  const canLinkAccount = state.signedIn && options.account && options.ownerExists && !options.accountLinked;
  const cancel = () => void call((c) => c.AuthCancel({}));
  const signOut = () => void call((c) => c.SignOut({}));

  const who = state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : COPY_NOT_SIGNED_IN;
  const pending = attempt === "pending";
  const failedCopy = attempt === "expired" ? COPY_DIDNT_FINISH : attempt === "refused" ? COPY_REFUSED : null;
  const pendingCopy = purpose === "add-passkey" ? COPY_ADDING_PASSKEY : purpose === "link-account" ? COPY_LINKING_ACCOUNT : COPY_PENDING;
  const message = pending ? (
    <span data-testid="sign-in-pending">{pendingCopy}</span>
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
  const signInButtons = (
    <>
      {options.account ? (
        <Button data-testid="sign-in-aftermath" variant="default" size="sm" disabled={busy} onClick={signIn}>
          {COPY_SIGN_IN_ACCOUNT}
        </Button>
      ) : null}
      {passkeySignIn ? (
        <Button data-testid="sign-in-passkey" variant={options.account ? "secondary" : "default"} size="sm" disabled={busy} onClick={signInPasskey}>
          {COPY_SIGN_IN_PASSKEY}
        </Button>
      ) : null}
    </>
  );
  // Signed out with nothing under way: the UI 8 sign-in drawing, what signing in gives, and how.
  if (!state.signedIn && !pending) {
    return (
      <EmptyState
        illustration="signIn"
        title={
          <span data-testid="sign-in-account" data-signed-in="false">
            {COPY_NOT_SIGNED_IN}
          </span>
        }
        description={
          <>
            {options.account ? COPY_SIGN_IN_ACCOUNT_HINT : COPY_SIGNED_OUT_HINT}
            {message === null ? null : (
              <>
                <br />
                {message}
              </>
            )}
          </>
        }
        action={signInButtons}
        className="py-8"
      />
    );
  }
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
        meta={state.signedIn ? (method === undefined ? COPY_SIGNED_IN : `${COPY_SIGNED_IN} ${method}`) : options.account ? COPY_SIGN_IN_ACCOUNT_HINT : COPY_SIGNED_OUT_HINT}
        trailing={
          <StatusBadge tone={pending ? "running" : state.signedIn ? "success" : "neutral"} dot>
            {pending ? "Waiting" : state.signedIn ? COPY_SIGNED_IN : COPY_SIGNED_OUT}
          </StatusBadge>
        }
      />
      {/* UI v2: Sign out is a row of its own, last; this line only holds what is under way. */}
      {message === null && !pending && !(state.signedIn ? canLinkAccount : true) ? null : (
        <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-2.5">
          {message === null ? null : <span className="mr-auto text-ui-sm text-text-muted">{message}</span>}
          {pending ? (
            <Button data-testid="sign-in-cancel" variant="secondary" size="sm" onClick={cancel}>
              {COPY_CANCEL}
            </Button>
          ) : state.signedIn ? (
            canLinkAccount ? (
              <Button data-testid="link-account" variant="secondary" size="sm" disabled={busy} onClick={linkAccount}>
                {COPY_LINK_ACCOUNT}
              </Button>
            ) : null
          ) : (
            signInButtons
          )}
        </div>
      )}
      {state.signedIn && options.account && options.accountLinked ? (
        <RowNote data-testid="account-connection" data-connected={options.accountConnected ? "true" : "false"}>
          {options.accountConnected ? COPY_CONNECTED : COPY_NOT_CONNECTED}
        </RowNote>
      ) : null}
      {state.signedIn ? (
        // A pending attempt (Connect, Add a passkey) owns the flow: nothing starts another.
        <PasskeyList passkeys={passkeys} busy={busy || pending} onAdd={addPasskey} onDelete={deletePasskey} deleteFailed={deleteFailed} />
      ) : null}
      {state.signedIn && !pending ? (
        <SettingRow
          label={COPY_SIGN_OUT}
          aside={
            <Button data-testid="sign-out" variant="secondary" size="sm" onClick={signOut}>
              {COPY_SIGN_OUT}
            </Button>
          }
        />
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
        hint={passkeys.length === 0 ? COPY_NO_PASSKEYS : passkeys.length === 1 ? "1 passkey" : `${passkeys.length} passkeys`}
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
/** Settings → Sign-in: the account line and the passkeys. No sign-in credential is ever asked for here. */
export function SignInSection() {
  if (window.aftermathShell === undefined) {
    return (
      <Section data-testid="settings-sign-in" title={TITLE}>
        <RowNote>{COPY_UNAVAILABLE}</RowNote>
      </Section>
    );
  }
  return (
    <div data-testid="settings-sign-in" className="flex flex-col gap-8">
      <Section title={TITLE} description={DESCRIPTION}>
        <AccountRows />
        <SettingRow
          label={COPY_DEVICES}
          hint={COPY_DEVICES_HINT}
          aside={
            <Button data-testid="sign-in-devices" variant="secondary" size="sm" onClick={() => selectSettingsTab("remote")}>
              {COPY_OPEN_DEVICES}
            </Button>
          }
        />
      </Section>
    </div>
  );
}
