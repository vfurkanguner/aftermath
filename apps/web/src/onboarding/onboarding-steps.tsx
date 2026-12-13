import {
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
import { AgentLogo, AgentLogoMark } from "@/components/agent-logo";
import { AccountAvatar } from "@/components/agent-mark";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { SectionGroup } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { refreshAccounts, useAccounts } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { useAddAccount } from "@/settings/accounts-section";
import { PhonePairingQr } from "@/settings/phone-pairing-qr";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import { planName } from "@/usage/plan-left";
import { type AgentState, agentState, type OrgMatch, pickedWorkspace, workEmailDomain } from "./onboarding-model";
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
    title: "How will you use Aftermath?",
    description: "With your team in an organization, or on your own. You can belong to several and switch from the sidebar.",
  },
  agents: {
    label: "Agents",
    title: "Your agents",
    description: "Found on this Mac. Each agent signs in with its own account. Aftermath starts them, it never reads your keys.",
  },
  machines: {
    label: "Machines",
    title: "Where your agents run",
    description: "Agents run on this Mac. Your other Macs and Aftermath Cloud can run them too, so work goes on while this Mac sleeps.",
  },
  project: {
    label: "Projects",
    title: "Your projects",
    description: "Git repositories found on this Mac. Add the ones to work in; a repository your organization shares a board for joins it.",
  },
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
  { icon: "computer", title: "Pick your machines", meta: "This Mac, your other Macs and Aftermath Cloud." },
  { icon: "folderAdd", title: "Add your projects", meta: "Git repositories found on this Mac." },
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
const COPY_SUGGESTED = "Suggested";
const COPY_JOIN_META = (domain: string) => `Matched by @${domain}`;
const COPY_NO_ORG = (domain: string) => `No organization uses @${domain} yet. Create one, or start on your own.`;
const COPY_NOT_SIGNED_IN_ORG = "Sign in with your work email to find your team's organization.";
const COPY_JUST_ME = "Just me";
const COPY_JUST_ME_META = "Boards stay on this Mac until you share one";
const COPY_CREATE_ORG = "Create an organization";
const COPY_CREATE_ORG_META = "For a team that is not on Aftermath yet";

/** A 40 px rounded tile at the head of a workspace choice or an agent row (UI v2 onboarding). */
function Tile({ children }: { readonly children: ReactNode }) {
  return (
    <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-text">
      {children}
    </span>
  );
}

/**
 * One workspace choice, a card of its own: the whole card is the radio, with its tile, its words
 * and a radio mark at the end (the picked one ringed in the tint).
 */
function ChoiceCard({
  choice,
  picked,
  tile,
  title,
  badge,
  meta,
  onPick,
}: {
  readonly choice: OnboardingWorkspaceChoice;
  readonly picked: boolean;
  readonly tile: ReactNode;
  readonly title: string;
  readonly badge?: string;
  readonly meta: string;
  readonly onPick: (choice: OnboardingWorkspaceChoice) => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={picked}
      data-testid={`onboarding-workspace-${choice}`}
      data-picked={picked ? "true" : "false"}
      onClick={() => onPick(choice)}
      className={cn(
        "flex w-full items-center gap-4 rounded-xl px-4 py-3 text-left outline-none ring-1 focus-visible:ring-3 focus-visible:ring-ring/50",
        picked ? "bg-selection ring-tint" : "bg-surface ring-border hover:bg-surface-2",
      )}
    >
      {tile}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span data-slot="choice-title" className="flex items-center gap-2 text-ui-base font-medium text-text">
          {title}
          {badge === undefined ? null : (
            <StatusBadge data-testid="onboarding-workspace-suggested" tone="info">
              {badge}
            </StatusBadge>
          )}
        </span>
        <span className="truncate text-ui-sm text-text-muted">{meta}</span>
      </span>
      <span
        aria-hidden="true"
        className={cn("size-4 shrink-0 rounded-full", picked ? "border-4 border-tint" : "border border-text-muted")}
      />
    </button>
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
      <div role="radiogroup" aria-label={STEP_COPY.workspace.title} className="flex flex-col gap-3">
        {match === null ? null : (
          <ChoiceCard
            choice="join"
            picked={picked === "join"}
            tile={<Avatar name={match.name} seed={match.domain} size="lg" className="rounded-lg" />}
            title={COPY_JOIN(match.name)}
            badge={COPY_SUGGESTED}
            meta={COPY_JOIN_META(match.domain)}
            onPick={onPick}
          />
        )}
        <ChoiceCard
          choice="personal"
          picked={picked === "personal"}
          tile={
            <Tile>
              <Icon name="account" size="lg" />
            </Tile>
          }
          title={COPY_JUST_ME}
          meta={COPY_JUST_ME_META}
          onPick={onPick}
        />
        <ChoiceCard
          choice="create"
          picked={picked === "create"}
          tile={
            <Tile>
              <Icon name="organization" size="lg" />
            </Tile>
          }
          title={COPY_CREATE_ORG}
          meta={COPY_CREATE_ORG_META}
          onPick={onPick}
        />
      </div>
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

/** Where each agent is installed from (its maker's own page). */
const INSTALL_URL: Readonly<Record<DetectableAgent, string>> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://github.com/openai/codex",
  gemini: "https://github.com/google-gemini/gemini-cli",
  antigravity: "https://antigravity.google",
};

const STATE_META: Readonly<Record<AgentState, string>> = {
  checking: "Looking on this Mac…",
  ready: "Signed in",
  "needs-login": "Installed, not signed in",
  missing: "Not installed",
  found: "Installed · Aftermath runs it soon",
  absent: "Not installed",
};

const COPY_READY = "Ready";
const COPY_DEFAULT_AGENT = "default agent";
const COPY_ADD_AGENT = "Sign in";
const COPY_ADD_AGENT_HINT = "Opens a login in a terminal. Setup steps aside meanwhile; resume it when you are done.";
const COPY_LOG_IN = "Sign in";
const COPY_INSTALL = "Install";
const COPY_CHECK_AGAIN = "Check again";
const COPY_DEFAULT_FOR_NEW = "Default for new chats";
const COPY_DEFAULT_FOR_NEW_META = "Change it any time in the composer";

/** The composer's default agent and model (`GetNewChatOptions`), as "Claude · Opus 5.5"; `null` until known. */
function useDefaultModel(): string | null {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetNewChatOptions({})).then((r) => {
      if (!live || !r.ok) return;
      const { agents, defaults } = r.value;
      const agent = agents.find((a) => a.id === defaults.agent);
      const model = agent?.models.find((m) => m.id === defaults.model);
      setLabel(agent === undefined ? null : model === undefined ? agent.label : `${agent.label} · ${model.label}`);
    });
    return () => {
      live = false;
    };
  }, []);
  return label;
}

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
 * logo, its state and what to do next (sign in, install), then the default for new chats. Claude
 * Code and Codex run in Aftermath: each one's state comes from its accounts (the accounts
 * feature), and Sign in opens that agent's own login. Claude Code stays the default agent; its
 * default account's plan shows once signed in.
 */
export function AgentsStep() {
  const accounts = useAccounts();
  const detected = useDetectedAgents();
  const defaultModel = useDefaultModel();
  const adder = useAddAccount("claude", accounts ?? []);
  const codexAdder = useAddAccount("codex", accounts ?? []);
  // A fresh read on arrival: a login finished in a terminal while the step was away.
  useEffect(() => void refreshAccounts(), []);
  const accountsOf = (kind: "claude" | "codex") => (accounts ?? []).filter((a) => a.kind === kind);
  const claudeAccounts = accountsOf("claude");
  const foundOf = (id: DetectableAgent): boolean | null => detected.agents?.find((a) => a.id === id)?.found ?? (detected.agents === null ? null : false);
  const stateOf = (id: DetectableAgent): AgentState =>
    id === "claude" || id === "codex"
      ? agentState(id, foundOf(id), accounts === null ? null : accountsOf(id).map((a) => a.status))
      : agentState(id, foundOf(id), null);
  const claudeState = stateOf("claude");
  const ready = claudeState === "ready";
  // The account to sign in: the default one, else the first; none yet → a new account.
  const toLogInOf = (kind: "claude" | "codex") => {
    const ofKind = accountsOf(kind);
    return ofKind.find((a) => a.isDefault && a.status !== "ok") ?? ofKind.find((a) => a.status !== "ok") ?? null;
  };
  const toLogIn = toLogInOf("claude");
  const plan = planName((claudeAccounts.find((a) => a.isDefault && a.status === "ok") ?? claudeAccounts.find((a) => a.status === "ok"))?.identity?.plan);
  const signIn = (kind: "claude" | "codex") => {
    const existing = toLogInOf(kind);
    if (existing !== null) {
      openAccountTerminal(existing.id, "login");
      pauseOnboarding();
      return;
    }
    // Steps aside for the login terminal; a refusal stays here, its reason shown.
    void (kind === "codex" ? codexAdder : adder).add().then((made) => made && pauseOnboarding());
  };
  const recheck = () => {
    detected.recheck();
    void refreshAccounts();
  };
  const meta = (id: DetectableAgent, state: AgentState): ReactNode => {
    if (id !== "claude") return STATE_META[state];
    const parts = [STATE_META[state], ...(state === "ready" && plan !== null ? [`Claude ${plan}`] : [])];
    return (
      <>
        {parts.join(" · ")} · <span data-testid="onboarding-agent-default">{COPY_DEFAULT_AGENT}</span>
      </>
    );
  };
  const action = (id: DetectableAgent, state: AgentState): ReactNode => {
    if (state === "ready")
      return (
        <span data-testid="onboarding-agents-status" data-ready="true" className="flex items-center gap-1 text-ui-sm text-status-success">
          <Icon name="check" size="sm" />
          {COPY_READY}
        </span>
      );
    if (state === "needs-login" && (id === "claude" || id === "codex"))
      return (
        <Button
          data-testid="onboarding-agent-login"
          variant="outline"
          size="sm"
          title={COPY_ADD_AGENT_HINT}
          disabled={adder.busy || codexAdder.busy}
          onClick={() => signIn(id)}
        >
          {toLogInOf(id) === null ? COPY_ADD_AGENT : COPY_LOG_IN}
        </Button>
      );
    if (state === "missing" || state === "absent")
      return (
        <Button data-testid="onboarding-agent-install" asChild variant="outline" size="sm">
          <a href={INSTALL_URL[id]} target="_blank" rel="noreferrer">
            {COPY_INSTALL}
          </a>
        </Button>
      );
    return null;
  };
  return (
    <div data-testid="onboarding-step-agents" className="flex flex-col gap-6">
      <Rows>
        {DETECTABLE_AGENTS.map((id) => {
          const state = stateOf(id);
          const path = detected.agents?.find((a) => a.id === id)?.path ?? null;
          const trailing = action(id, state);
          return (
            <ListItem
              key={id}
              data-testid="onboarding-agent"
              data-agent={id}
              data-state={state}
              className="rounded-none px-4 py-2"
              icon={<AgentLogo agent={id} />}
              title={AGENT_LABEL[id]}
              meta={<span title={path ?? undefined}>{meta(id, state)}</span>}
              trailing={
                id === "claude" && state !== "ready" ? (
                  // The Claude row always carries its status for the specs, ready or not.
                  <span data-testid="onboarding-agents-status" data-ready="false" className="flex items-center gap-2">
                    {trailing}
                  </span>
                ) : (
                  (trailing ?? undefined)
                )
              }
            />
          );
        })}
      </Rows>
      <div className="flex items-center gap-4">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-ui-base text-text">{COPY_DEFAULT_FOR_NEW}</span>
          <span className="text-ui-sm text-text-muted">{COPY_DEFAULT_FOR_NEW_META}</span>
        </span>
        <span data-testid="onboarding-default-model" className="flex h-8 items-center gap-2 rounded-md px-3 text-ui-base text-text ring-1 ring-border">
          <AgentLogoMark agent="claude" size="sm" />
          {defaultModel ?? AGENT_LABEL.claude}
        </span>
      </div>
      <div className="flex items-center justify-end gap-2">
        {(adder.error ?? codexAdder.error) === null ? null : (
          <span data-testid="onboarding-agent-error" className="mr-auto text-ui-sm text-status-danger">
            {adder.error ?? codexAdder.error}
          </span>
        )}
        <Button data-testid="onboarding-agent-refresh" variant="ghost" size="sm" onClick={recheck}>
          <Icon name="refresh" size="sm" />
          {COPY_CHECK_AGAIN}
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
