import { ACCOUNT_KIND_INFO, accountLabel, type RemoteHostState, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { AftermathMark } from "@/chat/aftermath-mark";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { refreshAccounts, useAccounts } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { addProject, useSidebarError, useWorkspace } from "@/data/store";
import { openAccountTerminal } from "@/dock/panel-openers";
import { STATUS_LABEL, STATUS_TONE } from "@/settings/account-row";
import { useAddAccount } from "@/settings/accounts-section";
import { PhonePairingQr } from "@/settings/phone-pairing-qr";
import { RowNote } from "@/settings/row-note";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import { pauseOnboarding } from "./onboarding-store";

/*
 * The bodies of onboarding's steps (spec 2026-12-11, "Desktop"). Each is usable on its own and
 * none is required: the frame's Skip always moves on. They act through the same calls as Settings
 * (accounts, projects, sign-in, pairing) and never read an agent's credentials: an agent account
 * is only its name and whether it is logged in.
 */

export const STEP_COPY = {
  welcome: { label: "Welcome", title: "Welcome to Aftermath", description: "A few steps to get you going. Each one can be skipped, and Settings has all of them later." },
  agents: {
    label: "Agent",
    title: "Your agent account",
    description: "Aftermath runs Claude Code with your own account. It only checks whether an account is logged in; it never reads its credentials.",
  },
  project: { label: "Project", title: "Add a project", description: "A project is a git repository on this Mac. Chats and cards work inside it." },
  "sign-in": {
    label: "Sign in",
    title: "Sign in",
    description: "Optional. With an Aftermath account your iPhone signs in as you and finds this Mac. Everything else works without one.",
  },
  phone: { label: "Phone", title: "Your phone", description: "Follow chats, answer approvals and watch cards from your iPhone." },
} as const;

/** What the welcome step lists: the steps to come. */
const WELCOME_ROWS: ReadonlyArray<{ readonly icon: IconName; readonly title: string; readonly meta: string; readonly signIn?: true }> = [
  { icon: "agent", title: "Check your agent account", meta: "Claude Code, logged in with your own account." },
  { icon: "folderAdd", title: "Add a project", meta: "A git repository to work in." },
  { icon: "account", title: "Sign in", meta: "Optional: your Aftermath account, for your phone.", signIn: true },
  { icon: "phone", title: "Connect your phone", meta: "The iPhone app, signed in or paired with a QR code." },
];

/** A step's rows: one grouped surface, as Settings shows rows. */
function Rows({ children, ...props }: { readonly children: ReactNode } & ComponentProps<"div">) {
  return <SectionGroup {...props}>{children}</SectionGroup>;
}

/** A round icon tile at the head of a row. */
function RowIcon({ name }: { readonly name: IconName }) {
  return (
    <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full bg-surface-2 text-text-muted">
      <Icon name={name} size="md" />
    </span>
  );
}

export function WelcomeStep({ accountSignIn }: { readonly accountSignIn: boolean }) {
  return (
    <div data-testid="onboarding-step-welcome" className="flex flex-col gap-6">
      <div className="flex justify-center">
        <AftermathMark className="size-16 text-text-muted" />
      </div>
      <Rows>
        {WELCOME_ROWS.filter((row) => accountSignIn || row.signIn !== true).map((row) => (
          <ListItem key={row.title} className="rounded-none px-4 py-3" icon={<RowIcon name={row.icon} />} title={row.title} meta={row.meta} />
        ))}
      </Rows>
    </div>
  );
}

const COPY_NO_AGENT = "No agent account yet";
const COPY_AGENT_READY = "Ready";
const COPY_AGENT_NEEDS_LOGIN = "Needs a login";
const COPY_ADD_AGENT = "Add Claude account";
const COPY_ADD_AGENT_HINT = "Opens a login in a terminal. Setup steps aside meanwhile; resume it when you are done.";
const COPY_LOG_IN = "Log in";
const COPY_CHECK_AGAIN = "Check again";

/** Agent accounts (the existing accounts feature): each one's name and login state, and a way to log in. */
export function AgentsStep() {
  const accounts = useAccounts();
  const adder = useAddAccount("claude", accounts ?? []);
  // A fresh read on arrival: a login finished in a terminal while the step was away.
  useEffect(() => void refreshAccounts(), []);
  const ready = accounts?.some((a) => a.status === "ok") === true;
  const login = (accountId: string) => {
    openAccountTerminal(accountId, "login");
    pauseOnboarding();
  };
  const add = () => {
    // Steps aside for the login terminal; a refusal stays here, its reason shown.
    void adder.add().then((made) => made && pauseOnboarding());
  };
  return (
    <div data-testid="onboarding-step-agents" className="flex flex-col gap-6">
      <Rows>
        <ListItem
          className="rounded-none px-4 py-3"
          icon={<RowIcon name="agent" />}
          title={ACCOUNT_KIND_INFO.claude.label}
          meta={accounts === null ? "Loading accounts…" : accounts.length === 0 ? COPY_NO_AGENT : `${accounts.length} account${accounts.length === 1 ? "" : "s"}`}
          trailing={
            <StatusBadge data-testid="onboarding-agents-status" data-ready={ready ? "true" : "false"} tone={ready ? "success" : "warning"} dot>
              {ready ? COPY_AGENT_READY : accounts?.length === 0 ? COPY_NO_AGENT : COPY_AGENT_NEEDS_LOGIN}
            </StatusBadge>
          }
        />
        {(accounts ?? []).map((a) => (
          <ListItem
            key={a.id}
            data-testid="onboarding-agent-row"
            data-status={a.status}
            className="rounded-none px-4 py-3"
            icon={<AccountAvatar name={a.identity?.email ?? accountLabel(a)} seed={a.id} className="size-8 text-ui-xs" />}
            title={accountLabel(a)}
            meta={ACCOUNT_KIND_INFO[a.kind].label}
            trailing={
              <>
                <StatusBadge tone={STATUS_TONE[a.status]} dot>
                  {STATUS_LABEL[a.status]}
                </StatusBadge>
                {a.status === "ok" ? null : (
                  <Button data-testid="onboarding-agent-login" variant="secondary" size="sm" onClick={() => login(a.id)}>
                    {COPY_LOG_IN}
                  </Button>
                )}
              </>
            }
          />
        ))}
      </Rows>
      <div className="flex items-center justify-end gap-2">
        {adder.error === null ? null : (
          <span data-testid="onboarding-agent-error" className="mr-auto text-ui-sm text-status-danger">
            {adder.error}
          </span>
        )}
        <Button data-testid="onboarding-agent-refresh" variant="secondary" size="sm" onClick={() => void refreshAccounts()}>
          <Icon name="refresh" size="sm" />
          {COPY_CHECK_AGAIN}
        </Button>
        {ready ? null : (
          <Button data-testid="onboarding-agent-add" variant="default" size="sm" title={COPY_ADD_AGENT_HINT} disabled={adder.busy} onClick={add}>
            <Icon name="add" size="sm" />
            {COPY_ADD_AGENT}
          </Button>
        )}
      </div>
    </div>
  );
}

const COPY_ADD_PROJECT = "Add a project";
const COPY_ADD_ANOTHER = "Add another";
const COPY_NO_PROJECT = "No project yet. Pick a folder that is a git repository.";

/** A project: the folder picker, as the sidebar's "Add project"; the projects already there. */
export function ProjectStep() {
  const workspace = useWorkspace();
  const error = useSidebarError();
  const [busy, setBusy] = useState(false);
  const projects = workspace?.projects ?? [];
  const add = () => {
    setBusy(true);
    void addProject().finally(() => setBusy(false));
  };
  return (
    <div data-testid="onboarding-step-project" className="flex flex-col gap-6">
      <Rows>
        {projects.length === 0 ? (
          <RowNote data-testid="onboarding-project-none">{COPY_NO_PROJECT}</RowNote>
        ) : (
          projects.map(({ project }) => (
            <ListItem
              key={project.id}
              data-testid="onboarding-project-row"
              className="rounded-none px-4 py-3"
              icon={<RowIcon name="folder" />}
              title={project.name}
              meta={<span className="truncate font-mono text-ui-xs">{project.path}</span>}
              trailing={
                <StatusBadge tone="success" dot>
                  Added
                </StatusBadge>
              }
            />
          ))
        )}
      </Rows>
      <div className="flex items-center justify-end gap-2">
        {error === null ? null : (
          <span data-testid="onboarding-project-error" className="mr-auto text-ui-sm text-status-danger">
            {error}
          </span>
        )}
        <Button data-testid="onboarding-project-add" variant={projects.length === 0 ? "default" : "secondary"} size="sm" disabled={busy} onClick={add}>
          <Icon name="folderAdd" size="sm" />
          {projects.length === 0 ? COPY_ADD_PROJECT : COPY_ADD_ANOTHER}
        </Button>
      </div>
    </div>
  );
}

const COPY_SIGN_IN = "Sign in";
const COPY_SIGN_IN_META = "Apple, Google or an email link, in your browser.";
const COPY_SIGNED_IN = "Signed in";
const COPY_NOT_SIGNED_IN = "Not signed in";
const COPY_WAITING = "Waiting for your browser…";
const COPY_CANCEL = "Cancel";
const COPY_DIDNT_FINISH = "Sign-in didn't finish. Try again, or skip it for now.";
const COPY_REFUSED = "Only this Mac's owner can sign in here.";

/** Sign in with the Aftermath account (only shown when this build has an auth Worker). */
export function SignInStep() {
  const { state, attempt } = useSignIn();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const pending = attempt === "pending";
  const signIn = () => {
    setBusy(true);
    setFailed(null);
    void startAuth("account", "sign-in")
      .then(setFailed)
      .finally(() => setBusy(false));
  };
  const message =
    failed ?? (state.signedIn ? null : attempt === "expired" ? COPY_DIDNT_FINISH : attempt === "refused" ? COPY_REFUSED : null);
  return (
    <div data-testid="onboarding-step-sign-in" className="flex flex-col gap-6">
      <Rows>
        <ListItem
          className="rounded-none px-4 py-3"
          icon={
            state.signedIn ? (
              <AccountAvatar name={state.name ?? state.email ?? "?"} seed={state.email ?? ""} className="size-8 text-ui-xs" />
            ) : (
              <RowIcon name="account" />
            )
          }
          title={
            <span data-testid="onboarding-sign-in-state" data-signed-in={state.signedIn ? "true" : "false"} className="font-medium">
              {state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : COPY_NOT_SIGNED_IN}
            </span>
          }
          meta={state.signedIn ? undefined : COPY_SIGN_IN_META}
          trailing={
            <StatusBadge tone={pending ? "running" : state.signedIn ? "success" : "neutral"} dot>
              {pending ? "Waiting" : state.signedIn ? COPY_SIGNED_IN : COPY_NOT_SIGNED_IN}
            </StatusBadge>
          }
        />
      </Rows>
      <div className="flex items-center justify-end gap-2">
        {pending ? (
          <span data-testid="onboarding-sign-in-pending" className="mr-auto text-ui-sm text-text-muted">
            {COPY_WAITING}
          </span>
        ) : message !== null ? (
          <span data-testid="onboarding-sign-in-failed" className="mr-auto text-ui-sm text-status-danger">
            {message}
          </span>
        ) : null}
        {pending ? (
          <Button data-testid="onboarding-sign-in-cancel" variant="secondary" size="sm" onClick={() => void call((c) => c.AuthCancel({}))}>
            {COPY_CANCEL}
          </Button>
        ) : state.signedIn ? null : (
          <Button data-testid="onboarding-sign-in" variant="default" size="sm" disabled={busy} onClick={signIn}>
            {COPY_SIGN_IN}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Baked in at build time (`AFTERMATH_IPHONE_APP_URL`, apps/web/vite.config.ts); absent in unit tests. */
declare const __AFTERMATH_IPHONE_APP_URL__: string | undefined;
const IPHONE_APP_URL = typeof __AFTERMATH_IPHONE_APP_URL__ === "string" && __AFTERMATH_IPHONE_APP_URL__ !== "" ? __AFTERMATH_IPHONE_APP_URL__ : null;

const COPY_DOWNLOAD = "Get Aftermath for iPhone";
const COPY_DOWNLOAD_META_LINK = "Install the app on your iPhone.";
const COPY_DOWNLOAD_META_NONE = "Install the Aftermath app on your iPhone first.";
const COPY_OPEN_LINK = "Open link";
const COPY_SAME_ACCOUNT = "Sign in with the same account";
const COPY_SAME_ACCOUNT_SIGNED_OUT = "Sign in on this Mac first (the step before), then sign in on your iPhone with the same account.";
const COPY_SAME_ACCOUNT_NOT_CONNECTED = "This Mac is signed in without your Aftermath account. Connect it in Settings → Accounts.";
const COPY_REMOTE_OFF = "Turn on remote access so your phone can reach this Mac.";
const COPY_TURN_ON = "Turn on remote access";
const COPY_QR = "Pair with a QR code";
const COPY_QR_META = "Scan a code from the iPhone app. Works without an account.";
const COPY_SHOW_QR = "Show QR code";
const COPY_QR_SIGN_IN_FIRST = "Pairing needs this Mac's owner signed in: sign in (or add a passkey in Settings → Accounts) first.";
const COPY_REMOTE_FAILED = "Could not turn on remote access. Try again, or do it in Settings → Remote access.";
const COPY_QR_FAILED = "Could not open pairing. Try again.";

/** The phone: the download link, signing in with the same account, or the QR pairing. */
export function PhoneStep({ options, onSignIn }: { readonly options: SignInOptions; readonly onSignIn: (() => void) | null }) {
  const { state } = useSignIn();
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // A pairing window this step opened closes with it (its link carries a one-time owner token).
  const opened = useRef(false);
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchRemoteHost({}), (next) => Effect.sync(() => setHost(next)))), []);
  useEffect(
    () => () => {
      if (opened.current) void call((c) => c.ClosePairingWindow({}));
    },
    [],
  );
  const on = host?.on === true;
  const turnOn = async (): Promise<boolean> => {
    if (on) return true;
    const r = await call((c) => c.SetRemoteAccess({ on: true }));
    if (!r.ok) setFailed(COPY_REMOTE_FAILED);
    return r.ok;
  };
  const run = (f: () => Promise<void>) => {
    setBusy(true);
    setFailed(null);
    void f().finally(() => setBusy(false));
  };
  const showQr = () =>
    run(async () => {
      if (!(await turnOn())) return;
      const r = await call((c) => c.OpenPairingWindow({ phone: true }));
      if (r.ok) opened.current = true;
      else setFailed(COPY_QR_FAILED);
    });
  const phoneUrl = host?.pairing?.phoneUrl;
  const accountReady = state.signedIn && options.accountConnected;
  return (
    <div data-testid="onboarding-step-phone" className="flex flex-col gap-6">
      <Rows>
        <ListItem
          data-testid="onboarding-phone-download"
          className="rounded-none px-4 py-3"
          icon={<RowIcon name="download" />}
          title={COPY_DOWNLOAD}
          meta={IPHONE_APP_URL === null ? COPY_DOWNLOAD_META_NONE : COPY_DOWNLOAD_META_LINK}
          trailing={
            IPHONE_APP_URL === null ? undefined : (
              <Button asChild variant="secondary" size="sm">
                <a data-testid="onboarding-phone-download-link" href={IPHONE_APP_URL} target="_blank" rel="noreferrer">
                  <Icon name="external" size="sm" />
                  {COPY_OPEN_LINK}
                </a>
              </Button>
            )
          }
        />
        {options.account ? (
          <ListItem
            data-testid="onboarding-phone-account"
            data-ready={accountReady ? "true" : "false"}
            className="rounded-none px-4 py-3"
            icon={<RowIcon name="account" />}
            title={COPY_SAME_ACCOUNT}
            meta={
              !state.signedIn
                ? COPY_SAME_ACCOUNT_SIGNED_OUT
                : !options.accountConnected
                  ? COPY_SAME_ACCOUNT_NOT_CONNECTED
                  : on
                    ? `Open Aftermath on your iPhone and sign in as ${state.email ?? state.name ?? "you"}. It finds this Mac by itself.`
                    : COPY_REMOTE_OFF
            }
            trailing={
              !state.signedIn && onSignIn !== null ? (
                <Button data-testid="onboarding-phone-go-sign-in" variant="secondary" size="sm" onClick={onSignIn}>
                  Sign in
                </Button>
              ) : accountReady && !on ? (
                <Button data-testid="onboarding-phone-remote-on" variant="secondary" size="sm" disabled={busy || host === null} onClick={() => run(async () => void (await turnOn()))}>
                  {COPY_TURN_ON}
                </Button>
              ) : accountReady ? (
                <StatusBadge tone="success" dot>
                  Ready
                </StatusBadge>
              ) : undefined
            }
          />
        ) : null}
        <ListItem
          data-testid="onboarding-phone-qr-row"
          className="rounded-none px-4 py-3"
          icon={<RowIcon name="phone" />}
          title={COPY_QR}
          meta={state.signedIn ? COPY_QR_META : COPY_QR_SIGN_IN_FIRST}
          trailing={
            phoneUrl === undefined ? (
              <Button data-testid="onboarding-phone-qr-show" variant="secondary" size="sm" disabled={busy || !state.signedIn || host === null} onClick={showQr}>
                {COPY_SHOW_QR}
              </Button>
            ) : undefined
          }
        />
        {phoneUrl === undefined ? null : (
          <div className="px-4 py-3">
            <PhonePairingQr url={phoneUrl} />
          </div>
        )}
      </Rows>
      {failed === null ? null : (
        <span data-testid="onboarding-phone-failed" className="text-ui-sm text-status-danger">
          {failed}
        </span>
      )}
    </div>
  );
}
