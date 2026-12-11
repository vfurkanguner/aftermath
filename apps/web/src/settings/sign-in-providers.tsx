import {
  APPLE_KEY_MAX,
  type AppleField,
  checkAppleClient,
  checkEmailSender,
  type EmailField,
  GOOGLE_CLIENT_FIELD_MAX,
  isEmailAddress,
  PEM_KEY_BEGIN,
  PEM_KEY_END,
} from "@aftermath/contracts";
import { Option, Stream } from "effect";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, SettingRow } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";

/*
 * Settings → Sign-in's optional providers (remote-access spec, amendment 2026-12-10): Sign in with
 * Apple and email magic links (Cloudflare Email Sending). Each form says where its values come
 * from, checks them as the owner types (`checkAppleClient`, `checkEmailSender`) and saves them
 * through the desktop main into the Keychain. Nothing secret is ever read back: a saved provider
 * shows "set up", with Replace (type again) and Clear.
 */

const COPY_SAVE_FAILED = "Could not save. Check the values and try again.";

/** The "where do these come from" steps every provider form opens with. */
export function SetupSteps({ steps, testId }: { readonly steps: readonly React.ReactNode[]; readonly testId: string }) {
  return (
    <ol data-testid={testId} className="list-decimal space-y-1 px-8 pt-1 pb-2 text-ui-sm text-text-muted">
      {steps.map((step, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed copy
        <li key={i}>{step}</li>
      ))}
    </ol>
  );
}

function StatusRow({ label, configured, testId, on, off }: { label: string; configured: boolean; testId: string; on: string; off: string }) {
  return (
    <SettingRow
      label={label}
      aside={
        <StatusBadge data-testid={testId} data-configured={configured ? "true" : "false"} tone={configured ? "success" : "neutral"}>
          {configured ? on : off}
        </StatusBadge>
      }
    />
  );
}

const APPLE_STEPS: readonly React.ReactNode[] = [
  <>
    At <b>developer.apple.com → Certificates, Identifiers &amp; Profiles → Identifiers</b>, make a <b>Services ID</b> (e.g.
    com.example.aftermath.signin) and turn on Sign in with Apple.
  </>,
  <>
    Deploy the relay in <code>infra/apple-relay</code> on a domain of yours (<code>npx wrangler deploy</code>). Apple only returns to
    an https address, never to this Mac. Add <code>https://&lt;your relay&gt;/apple/callback</code> as the Services ID's Return URL.
  </>,
  <>
    Under <b>Keys</b>, make a key with Sign in with Apple and download its <code>.p8</code> file (Apple lets you download it once).
    Note its <b>Key ID</b>.
  </>,
  <>
    Your <b>Team ID</b> is the 10 characters at the top right of the developer page.
  </>,
];

const APPLE_LABELS: Readonly<Record<AppleField, string>> = {
  servicesId: "Services ID",
  teamId: "Team ID",
  keyId: "Key ID",
  privateKey: "Private key (.p8)",
  returnUrl: "Return URL",
};

/** Sign in with Apple: Services ID, Team ID, Key ID, the `.p8` key and the relay's return URL. */
export function AppleSection({ configured, onChange }: { readonly configured: boolean; readonly onChange: (configured: boolean) => void }) {
  const shell = window.aftermathShell;
  const empty: Record<AppleField, string> = { servicesId: "", teamId: "", keyId: "", privateKey: "", returnUrl: "" };
  const [values, setValues] = useState(empty);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { value, errors } = checkAppleClient(values);
  const valid = Object.keys(errors).length === 0;

  const apply = (next: typeof value | null) => {
    if (shell?.setAppleClient === undefined) return;
    setBusy(true);
    setFailed(false);
    shell
      .setAppleClient(next)
      .then(
        () => {
          onChange(next !== null);
          setValues(empty);
          setTouched(false);
        },
        () => setFailed(true),
      )
      .finally(() => setBusy(false));
  };
  const field = (key: AppleField, input: React.ReactElement<{ id?: string }>) => (
    <Field label={APPLE_LABELS[key]} error={touched && values[key] !== "" ? errors[key] : undefined}>
      {input}
    </Field>
  );
  const set = (key: AppleField) => (e: { target: { value: string } }) => {
    setTouched(true);
    setValues((v) => ({ ...v, [key]: e.target.value }));
  };

  return (
    <Section
      data-testid="settings-apple"
      title="Sign in with Apple"
      description="Optional. Kept in the macOS Keychain, never in Aftermath's data. With an account on this Mac, only that account's Apple ID signs in; link it below once signed in."
    >
      <StatusRow label="Apple" configured={configured} testId="apple-client-status" on="Sign in with Apple is set up" off="Sign in with Apple is not set up" />
      <SetupSteps steps={APPLE_STEPS} testId="apple-steps" />
      <div className="flex flex-col gap-3 px-4 py-3">
        {field("servicesId", <Input data-testid="apple-services-id" placeholder="com.example.aftermath.signin" autoComplete="off" spellCheck={false} maxLength={GOOGLE_CLIENT_FIELD_MAX} value={values.servicesId} onChange={set("servicesId")} />)}
        {field("teamId", <Input data-testid="apple-team-id" placeholder="ABCDE12345" autoComplete="off" spellCheck={false} maxLength={10} value={values.teamId} onChange={set("teamId")} />)}
        {field("keyId", <Input data-testid="apple-key-id" placeholder="KEY1234567" autoComplete="off" spellCheck={false} maxLength={10} value={values.keyId} onChange={set("keyId")} />)}
        {field(
          "privateKey",
          <Textarea
            data-testid="apple-private-key"
            placeholder={`${PEM_KEY_BEGIN}\n…\n${PEM_KEY_END}`}
            autoComplete="off"
            spellCheck={false}
            rows={4}
            maxLength={APPLE_KEY_MAX}
            value={values.privateKey}
            onChange={set("privateKey")}
          />,
        )}
        {field("returnUrl", <Input data-testid="apple-return-url" placeholder="https://signin.example.com/apple/callback" autoComplete="off" spellCheck={false} maxLength={GOOGLE_CLIENT_FIELD_MAX} value={values.returnUrl} onChange={set("returnUrl")} />)}
        <div className="flex items-center justify-end gap-2">
          {failed ? (
            <span role="alert" className="mr-auto text-ui-sm text-status-danger">
              {COPY_SAVE_FAILED}
            </span>
          ) : null}
          <Button data-testid="apple-client-clear" variant="danger" size="sm" disabled={busy || !configured} onClick={() => apply(null)}>
            Clear
          </Button>
          <Button data-testid="apple-client-save" variant="secondary" size="sm" disabled={busy || !valid} onClick={() => apply(value)}>
            {configured ? "Replace" : "Save"}
          </Button>
        </div>
      </div>
    </Section>
  );
}

const EMAIL_STEPS: readonly React.ReactNode[] = [
  <>
    In the Cloudflare dashboard, onboard a domain to <b>Email Service → Email Sending</b> (or <code>npx wrangler email sending enable example.com</code>).
    It adds the SPF and DKIM records. Add a DMARC record too, e.g. <code>v=DMARC1; p=quarantine</code>.
  </>,
  <>
    Make an <b>API token</b> (My Profile → API Tokens) with the <b>Email Sending</b> permission only.
  </>,
  <>
    Your <b>Account ID</b> is on the account's home page. The sender is any address on the onboarded domain.
  </>,
  <>
    Signed up with Apple's <b>Hide My Email</b>? Apple's relay delivers only from senders registered in your Apple developer account (
    <b>Sign in with Apple for Email Communication</b>). Register this sender there, or the link never arrives.
  </>,
];
const COPY_CLEAR_LAST =
  "If email links are your only way to sign in (no passkey, no Google or Apple), clearing the sender leaves this Mac's account with none until you set it up again.";

const EMAIL_LABELS: Readonly<Record<EmailField, string>> = { accountId: "Account ID", apiToken: "API token", from: "Sender address" };

const TEST_FAILURE_COPY: Readonly<Record<string, string>> = {
  "not-set-up": "Save the sender first.",
  "invalid-address": "That isn't an email address.",
  "rate-limited": "Too many emails to this address for now.",
  rejected: "Cloudflare refused it.",
  unreachable: "Cloudflare could not be reached.",
};

/** Magic links: Cloudflare account id, an Email-Sending-only token, the sender, and "Send test email". */
export function EmailSection({ configured, onChange }: { readonly configured: boolean; readonly onChange: (configured: boolean) => void }) {
  const shell = window.aftermathShell;
  const empty: Record<EmailField, string> = { accountId: "", apiToken: "", from: "" };
  const [values, setValues] = useState(empty);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const { value, errors } = checkEmailSender(values);
  const valid = Object.keys(errors).length === 0;

  const apply = (next: typeof value | null) => {
    if (shell?.setEmailSender === undefined) return;
    setBusy(true);
    setFailed(false);
    shell
      .setEmailSender(next)
      .then(
        () => {
          onChange(next !== null);
          setValues(empty);
          setTouched(false);
        },
        () => setFailed(true),
      )
      .finally(() => setBusy(false));
  };
  // Clearing the sender may leave a magic-link owner no way in: ask first when nothing else is seen.
  // The account's passkeys and linked providers are read for the signed-in account only, so the
  // check runs only while signed in (signed out, they would read as none and warn wrongly).
  const clear = () => {
    setBusy(true);
    void Promise.all([
      call((c) => c.GetSignInOptions({})),
      call((c) => c.ListPasskeys({})),
      call((c) => c.AuthState({}).pipe(Stream.runHead)),
    ])
      .then(([options, passkeys, state]) => {
        const signedIn = state.ok && Option.isSome(state.value) && state.value.value.signedIn;
        const emailOnly =
          signedIn &&
          options.ok &&
          options.value.ownerExists &&
          options.value.ownerEmailVerified &&
          !options.value.accountHasGoogle &&
          !options.value.accountHasApple &&
          passkeys.ok &&
          passkeys.value.length === 0;
        setBusy(false);
        if (emailOnly) setConfirmClear(true);
        else apply(null);
      }, () => setBusy(false));
  };
  const sendTest = () => {
    setTestResult(null);
    setBusy(true);
    void call((c) => c.SendTestEmail({ to: testTo.trim() }))
      .then((r) => {
        if (r.ok) {
          setTestResult({ ok: true, text: "Sent. Check that inbox." });
          return;
        }
        const error = r.error as { reason?: string; detail?: string | null };
        const base = TEST_FAILURE_COPY[error.reason ?? ""] ?? "Could not send.";
        setTestResult({ ok: false, text: error.detail === null || error.detail === undefined ? base : `${base} (${error.detail})` });
      })
      .finally(() => setBusy(false));
  };
  const set = (key: EmailField) => (e: { target: { value: string } }) => {
    setTouched(true);
    setValues((v) => ({ ...v, [key]: e.target.value }));
  };
  const field = (key: EmailField, input: React.ReactElement<{ id?: string }>) => (
    <Field label={EMAIL_LABELS[key]} error={touched && values[key] !== "" ? errors[key] : undefined}>
      {input}
    </Field>
  );

  return (
    <Section
      data-testid="settings-email"
      title="Email sign-in link"
      description="Optional. Aftermath emails a single-use link (10 minutes) through your Cloudflare Email Sending. The token is kept in the macOS Keychain, never in Aftermath's data."
    >
      <StatusRow label="Email" configured={configured} testId="email-sender-status" on="Email links are set up" off="Email links are not set up" />
      <SetupSteps steps={EMAIL_STEPS} testId="email-steps" />
      <div className="flex flex-col gap-3 px-4 py-3">
        {field("accountId", <Input data-testid="email-account-id" placeholder="32 hex characters" autoComplete="off" spellCheck={false} maxLength={64} value={values.accountId} onChange={set("accountId")} />)}
        {field("apiToken", <Input data-testid="email-api-token" type="password" autoComplete="off" spellCheck={false} maxLength={200} value={values.apiToken} onChange={set("apiToken")} />)}
        {field("from", <Input data-testid="email-from" placeholder="signin@example.com" autoComplete="off" spellCheck={false} maxLength={254} value={values.from} onChange={set("from")} />)}
        <div className="flex items-center justify-end gap-2">
          {failed ? (
            <span role="alert" className="mr-auto text-ui-sm text-status-danger">
              {COPY_SAVE_FAILED}
            </span>
          ) : null}
          <Button data-testid="email-sender-clear" variant="danger" size="sm" disabled={busy || !configured || confirmClear} onClick={clear}>
            Clear
          </Button>
          <Button data-testid="email-sender-save" variant="secondary" size="sm" disabled={busy || !valid} onClick={() => apply(value)}>
            {configured ? "Replace" : "Save"}
          </Button>
        </div>
        {confirmClear ? (
          <div data-testid="email-sender-clear-confirm" className="flex flex-col gap-2">
            <span role="alert" className="text-ui-sm text-status-danger">
              {COPY_CLEAR_LAST}
            </span>
            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setConfirmClear(false)}>
                Keep
              </Button>
              <Button
                data-testid="email-sender-clear-anyway"
                variant="danger"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirmClear(false);
                  apply(null);
                }}
              >
                Clear anyway
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      {configured ? (
        <div className="flex flex-col gap-2 px-4 py-3">
          <Field label="Send a test email to">
            <Input data-testid="email-test-to" placeholder="you@example.com" autoComplete="off" spellCheck={false} maxLength={254} value={testTo} onChange={(e) => setTestTo(e.target.value)} />
          </Field>
          <div className="flex items-center justify-end gap-2">
            {testResult === null ? null : (
              <span data-testid="email-test-result" data-ok={testResult.ok ? "true" : "false"} className={testResult.ok ? "mr-auto text-ui-sm text-text-muted" : "mr-auto text-ui-sm text-status-danger"}>
                {testResult.text}
              </span>
            )}
            <Button data-testid="email-test-send" variant="secondary" size="sm" disabled={busy || !isEmailAddress(testTo.trim())} onClick={sendTest}>
              Send test email
            </Button>
          </div>
        </div>
      ) : null}
    </Section>
  );
}
