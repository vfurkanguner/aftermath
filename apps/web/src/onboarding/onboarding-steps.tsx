import {
  ACCOUNT_KIND_INFO,
  accountLabel,
  DETECTABLE_AGENTS,
  type DetectableAgent,
  type DetectedAgent,
  type OnboardingPrefs,
  type OnboardingWorkspaceChoice,
  type RemoteHostState,
  type SignInOptions,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { refreshAccounts, selectAccount, useAccounts } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { addProject, useSidebarError, useWorkspace } from "@/data/store";
import { openAccountTerminal } from "@/dock/panel-openers";
import { STATUS_LABEL, STATUS_TONE } from "@/settings/account-row";
import { useAddAccount } from "@/settings/accounts-section";
import { PhonePairingQr } from "@/settings/phone-pairing-qr";
import { RowNote } from "@/settings/row-note";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import { type AgentState, agentState, type OrgMatch, pickedWorkspace, RUNNABLE_AGENTS, workEmailDomain } from "./onboarding-model";
import { pauseOnboarding } from "./onboarding-store";

/*
 * The bodies of onboarding's steps (spec 2026-12-11, "Desktop"). Each is usable on its own and
 * none is required: the frame's Skip always moves on. They act through the same calls as Settings
 * (accounts, projects, sign-in, pairing) and never read an agent's credentials: an agent account
 * is only its name and whether it is logged in.
 */

export const STEP_COPY = {
  welcome: { label: "Welcome", title: "Welcome to Aftermath", description: "A few steps to get you going. Each one can be skipped, and Settings has all of them later." },
  workspace: {
    label: "Workspace",
    title: "Where your boards live",
    description: "Work with your team in an organization, or on your own. Chats, code and agent accounts always stay on this Mac.",
  },
  agents: {
    label: "Agents",
    title: "Agents on this Mac",
    description: "The coding agents installed here, and the one new chats start with. Aftermath only checks whether each is installed and logged in; it never reads credentials.",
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
  { icon: "account", title: "Sign in", meta: "Optional: your Aftermath account, for your team and your phone.", signIn: true },
  { icon: "accounts", title: "Pick a workspace", meta: "Your organization, or just you." },
  { icon: "agent", title: "Check your agents", meta: "Claude Code and the other agents on this Mac." },
  { icon: "folderAdd", title: "Add a project", meta: "A git repository to work in." },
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
      {/* UI 9: the header's welcome illustration greets; the rows say what comes next. */}
      <Rows>
        {WELCOME_ROWS.filter((row) => accountSignIn || row.signIn !== true).map((row) => (
          <ListItem key={row.title} className="rounded-none px-4 py-3" icon={<RowIcon name={row.icon} />} title={row.title} meta={row.meta} />
        ))}
      </Rows>
    </div>
  );
}

const COPY_JOIN = (name: string) => `Join ${name}`;
const COPY_JOIN_META = (domain: string) => `Your team's organization: everyone with an @${domain} email can join.`;
const COPY_NO_ORG = (domain: string) => `No organization uses @${domain} yet. Create one, or start on your own.`;
const COPY_NOT_SIGNED_IN_ORG = "Sign in with your work email to find your team's organization.";
const COPY_JUST_ME = "Just me";
const COPY_JUST_ME_META = "Boards stay on this Mac, in Personal. Share one with a team any time.";
const COPY_CREATE_ORG = "Create an organization";
const COPY_CREATE_ORG_META = "Name it, invite your team and connect GitHub, Jira or Linear after setup.";

/** One workspace choice: a whole row is the radio. */
function ChoiceRow({
  choice,
  picked,
  icon,
  title,
  meta,
  onPick,
}: {
  readonly choice: OnboardingWorkspaceChoice;
  readonly picked: boolean;
  readonly icon: IconName;
  readonly title: string;
  readonly meta: string;
  readonly onPick: (choice: OnboardingWorkspaceChoice) => void;
}) {
  return (
    <ListItem
      asChild
      selected={picked}
      className="rounded-none px-4 py-3"
      icon={<RowIcon name={icon} />}
      title={<span className="font-medium">{title}</span>}
      meta={meta}
      trailing={picked ? <Icon name="success" size="md" weight="fill" className="text-tint" /> : undefined}
    >
      <button type="button" role="radio" aria-checked={picked} data-testid={`onboarding-workspace-${choice}`} data-picked={picked ? "true" : "false"} onClick={() => onPick(choice)} />
    </ListItem>
  );
}

/**
 * Where the boards live: Join the organization matched by the signed-in email's domain, Just me,
 * or Create one. `match` is that organization when one uses the domain: organizations come with
 * "Sharing and organizations" (UI v2 Goal 5), so until a host can look one up it is `null` and
 * the step says which domain it checked. The pick is stored at once (`workspace` in the progress).
 */
export function WorkspaceStep({
  prefs,
  match = null,
  onPick,
}: {
  readonly prefs: OnboardingPrefs;
  readonly match?: OrgMatch | null;
  readonly onPick: (choice: OnboardingWorkspaceChoice) => void;
}) {
  const { state } = useSignIn();
  const domain = state.signedIn ? workEmailDomain(state.email) : null;
  const picked = pickedWorkspace(prefs.workspace, match);
  const note = match !== null ? null : domain !== null ? COPY_NO_ORG(domain) : state.signedIn ? null : COPY_NOT_SIGNED_IN_ORG;
  return (
    <div data-testid="onboarding-step-workspace" className="flex flex-col gap-6">
      <Rows role="radiogroup" aria-label={STEP_COPY.workspace.title}>
        {match === null ? null : (
          <ChoiceRow choice="join" picked={picked === "join"} icon="accounts" title={COPY_JOIN(match.name)} meta={COPY_JOIN_META(match.domain)} onPick={onPick} />
        )}
        <ChoiceRow choice="personal" picked={picked === "personal"} icon="account" title={COPY_JUST_ME} meta={COPY_JUST_ME_META} onPick={onPick} />
        <ChoiceRow choice="create" picked={picked === "create"} icon="add" title={COPY_CREATE_ORG} meta={COPY_CREATE_ORG_META} onPick={onPick} />
      </Rows>
      {note === null ? null : (
        <span data-testid="onboarding-workspace-note" className="text-ui-sm text-text-muted">
          {note}
        </span>
      )}
    </div>
  );
}

/** Each agent's name as its maker calls the product. */
const AGENT_LABEL: Readonly<Record<DetectableAgent, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
};

const STATE_BADGE: Readonly<Record<AgentState, { readonly tone: StatusTone; readonly label: string }>> = {
  checking: { tone: "neutral", label: "Checking…" },
  ready: { tone: "success", label: "Ready" },
  "needs-login": { tone: "warning", label: "Needs a login" },
  missing: { tone: "warning", label: "Not installed" },
  found: { tone: "info", label: "Installed" },
  absent: { tone: "neutral", label: "Not found" },
};

const STATE_META: Readonly<Record<AgentState, string>> = {
  checking: "Looking on this Mac…",
  ready: "Installed and logged in.",
  "needs-login": "Installed. Log in with your own account to use it.",
  missing: "Install Claude Code, then check again.",
  found: "Installed. Aftermath can't run it yet: coming soon.",
  absent: "Not installed on this Mac.",
};

const COPY_DEFAULT = "Default";
const COPY_DEFAULT_HINT = "New chats and cards start with this agent.";
const COPY_ADD_AGENT = "Add Claude account";
const COPY_ADD_AGENT_HINT = "Opens a login in a terminal. Setup steps aside meanwhile; resume it when you are done.";
const COPY_LOG_IN = "Log in";
const COPY_MAKE_DEFAULT = "Make default";
const COPY_CHECK_AGAIN = "Check again";

/** This Mac's agents (`DetectAgents`, a file check), `null` until the first answer. */
function useDetectedAgents(): { readonly agents: ReadonlyArray<DetectedAgent> | null; readonly recheck: () => void } {
  const [agents, setAgents] = useState<ReadonlyArray<DetectedAgent> | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    void call((c) => c.DetectAgents({})).then((r) => {
      // A refusal (an older host): every agent shown as not found rather than checking forever.
      if (live) setAgents(r.ok ? r.value : DETECTABLE_AGENTS.map((id) => ({ id, found: false, path: null })));
    });
    return () => {
      live = false;
    };
  }, [round]);
  return { agents, recheck: () => setRound((n) => n + 1) };
}

/**
 * The agents found on this Mac: Claude Code, Codex, Gemini CLI and Antigravity, each with its real
 * logo and its state, and the default agent. Claude Code is the one Aftermath runs today, so it is
 * the default; its accounts (the existing accounts feature) are listed under it with their login
 * state, a Log in, and which account is the default.
 */
export function AgentsStep() {
  const accounts = useAccounts();
  const detected = useDetectedAgents();
  const adder = useAddAccount("claude", accounts ?? []);
  // A fresh read on arrival: a login finished in a terminal while the step was away.
  useEffect(() => void refreshAccounts(), []);
  const claudeAccounts = (accounts ?? []).filter((a) => a.kind === "claude");
  const foundOf = (id: DetectableAgent): boolean | null => detected.agents?.find((a) => a.id === id)?.found ?? (detected.agents === null ? null : false);
  const claudeState = agentState("claude", foundOf("claude"), accounts === null ? null : claudeAccounts.map((a) => a.status));
  const ready = claudeState === "ready";
  const login = (accountId: string) => {
    openAccountTerminal(accountId, "login");
    pauseOnboarding();
  };
  const add = () => {
    // Steps aside for the login terminal; a refusal stays here, its reason shown.
    void adder.add().then((made) => made && pauseOnboarding());
  };
  const recheck = () => {
    detected.recheck();
    void refreshAccounts();
  };
  return (
    <div data-testid="onboarding-step-agents" className="flex flex-col gap-6">
      <Rows>
        {DETECTABLE_AGENTS.map((id) => {
          const state = id === "claude" ? claudeState : agentState(id, foundOf(id), null);
          const badge = STATE_BADGE[state];
          const path = detected.agents?.find((a) => a.id === id)?.path ?? null;
          return (
            <ListItem
              key={id}
              data-testid="onboarding-agent"
              data-agent={id}
              data-state={state}
              className="rounded-none px-4 py-3"
              icon={<AgentLogo agent={id} />}
              title={<span className="font-medium">{AGENT_LABEL[id]}</span>}
              meta={<span title={path ?? undefined}>{STATE_META[state]}</span>}
              trailing={
                <>
                  {RUNNABLE_AGENTS.has(id) ? (
                    <StatusBadge data-testid="onboarding-agent-default" tone="info" title={COPY_DEFAULT_HINT}>
                      {COPY_DEFAULT}
                    </StatusBadge>
                  ) : null}
                  <StatusBadge
                    data-testid={id === "claude" ? "onboarding-agents-status" : undefined}
                    data-ready={id === "claude" ? (ready ? "true" : "false") : undefined}
                    tone={badge.tone}
                    dot
                  >
                    {badge.label}
                  </StatusBadge>
                </>
              }
            />
          );
        })}
      </Rows>
      {claudeAccounts.length === 0 ? null : (
        <Rows aria-label={`${AGENT_LABEL.claude} accounts`}>
          {claudeAccounts.map((a) => (
            <ListItem
              key={a.id}
              data-testid="onboarding-agent-row"
              data-status={a.status}
              data-default={a.isDefault ? "true" : "false"}
              className="rounded-none px-4 py-3"
              icon={<AccountAvatar name={a.identity?.email ?? accountLabel(a)} seed={a.id} className="size-8 text-ui-xs" />}
              title={accountLabel(a)}
              meta={a.isDefault ? `${ACCOUNT_KIND_INFO[a.kind].label} · default account` : ACCOUNT_KIND_INFO[a.kind].label}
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
                  {a.isDefault || a.status !== "ok" ? null : (
                    <Button data-testid="onboarding-agent-make-default" variant="secondary" size="sm" onClick={() => selectAccount(a.id)}>
                      {COPY_MAKE_DEFAULT}
                    </Button>
                  )}
                </>
              }
            />
          ))}
        </Rows>
      )}
      <div className="flex items-center justify-end gap-2">
        {adder.error === null ? null : (
          <span data-testid="onboarding-agent-error" className="mr-auto text-ui-sm text-status-danger">
            {adder.error}
          </span>
        )}
        <Button data-testid="onboarding-agent-refresh" variant="secondary" size="sm" onClick={recheck}>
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
