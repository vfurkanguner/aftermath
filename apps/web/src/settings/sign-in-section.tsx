import { GOOGLE_CLIENT_FIELD_MAX } from "@aftermath/contracts";
import { useEffect, useState } from "react";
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
