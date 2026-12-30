import { type AccountKind, AGENT_NAMES, DETECTABLE_AGENTS, type DetectableAgent, type DetectedAgent, isMoreAgent, type OnboardingPrefs, type OnboardingWorkspaceChoice, type SignInOptions } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentLogo, AgentLogoMark } from "@/components/agent-logo";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { refreshAccounts, useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { useAddAccount } from "@/settings/accounts-section";
import { useSignIn } from "@/settings/sign-in-section";
import { planName } from "@/usage/plan-math";
import { type AgentState, agentState, type OrgMatch, pickedWorkspace, RUNNABLE_AGENTS, workEmailDomain } from "./onboarding-model";
import { pauseOnboarding } from "./onboarding-store";
import { Chip, Group, GROUP_ROW } from "./onboarding-ui";
import { SignInScreens } from "./sign-in-screens";

/*
 * The bodies of onboarding's steps (spec 2026-12-11, "Desktop"). Each is usable on its own and
 * none is required: the frame's Skip always moves on. They act through the same calls as Settings
 * (accounts, projects, sign-in, pairing) and never read an agent's credentials: an agent account
 * is only its name and whether it is logged in.
 */

/**
 * Each step's label (the list), title, and words under it. `lead`: the design shows the words; the
 * other steps keep them for screen readers only (UI v3: no explanatory subtitles).
 */
export const STEP_COPY = {
  welcome: { label: "Welcome", title: "Welcome to Aftermath", description: "A few short steps. Each one can be skipped", lead: true },
  workspace: {
    label: "Workspace",
    title: "How will you use Aftermath?",
    description: "With your team in an organization, or on your own. You can belong to several and switch from the sidebar.",
    lead: false,
  },
  agents: { label: "Agents", title: "Your agents", description: "Each agent signs in with its own account", lead: true },
  machines: {
    label: "Machines",
    title: "Where agents run",
    description: "This Mac, your other Macs signed in to the same account, and Aftermath Cloud when they are asleep or busy.",
    lead: false,
  },
  project: { label: "Projects", title: "Add your projects", description: "Git repositories found on this Mac", lead: true },
  "sign-in": {
    label: "Sign in",
    title: "Sign in",
    description: "Optional. With an Aftermath account your iPhone signs in as you and finds this Mac. Everything else works without one.",
    lead: false,
  },
  prefs: { label: "Preferences", title: "Make it yours", description: "Each of these is also in Settings.", lead: false },
  phone: {
    label: "Phone",
    title: "Your phone",
    description: "Follow threads, answer approvals and watch the board from your iPhone.",
    lead: false,
  },
} as const;

/** What the welcome step lists: the steps to come. */
const WELCOME_ROWS: ReadonlyArray<{ readonly icon: IconName; readonly title: string; readonly meta: string; readonly signIn?: true }> = [
  { icon: "account", title: "Sign in", meta: "Optional, for your team and your phone", signIn: true },
  { icon: "organization", title: "Pick a workspace", meta: "Your organization, or just you" },
  { icon: "agent", title: "Check your agents", meta: "Claude Code and the other agents on this Mac" },
  { icon: "computer", title: "Pick your machines", meta: "This Mac, your other Macs and Aftermath Cloud" },
  { icon: "folder", title: "Add your projects", meta: "Git repositories found on this Mac" },
  { icon: "theme", title: "Make it yours", meta: "Theme, approvals and notifications" },
  { icon: "phone", title: "Connect your phone", meta: "The iPhone app" },
];

/** `signIn`: signing in is a step still to come. */
export function WelcomeStep({ signIn }: { readonly signIn: boolean }) {
  return (
    <div data-testid="onboarding-step-welcome" className="flex flex-col gap-5">
      <div className="grid grid-cols-3 gap-3 max-md:grid-cols-2">
        {WELCOME_ROWS.filter((row) => signIn || row.signIn !== true).map((row) => (
          <div key={row.title} className="flex min-h-37 flex-col gap-5 rounded-card bg-surface p-5 ring-1 ring-sidebar-line ring-inset">
            <span aria-hidden="true" className="flex size-9 items-center justify-center rounded-lg bg-text/5 text-text">
              <Icon name={row.icon} size="md" />
            </span>
            <span className="flex flex-col gap-1">
              <span className="text-ui-md font-semibold text-text">{row.title}</span>
              <span className="text-ui-sm text-text-muted">{row.meta}</span>
            </span>
          </div>
        ))}
      </div>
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
const COPY_CREATE_ORG_META = "For a team not on Aftermath yet";

/** A 34 px rounded tile at the head of a workspace choice (`.s3-opt`'s tile). */
function Tile({ children }: { readonly children: ReactNode }) {
  return (
    <span aria-hidden="true" className="flex size-8.5 shrink-0 items-center justify-center rounded-lg bg-s3-fill text-text">
      {children}
    </span>
  );
}

/**
 * One workspace choice, a card of its own (`.s3-opt`): the whole card is the radio, with its tile,
 * its words and a radio mark at the end; the picked one is ringed in the text colour.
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
        "flex w-full items-center gap-3 rounded-card bg-surface px-3.5 py-3 text-left outline-none ring-inset focus-visible:ring-3 focus-visible:ring-ring/50",
        picked ? "ring-2 ring-text" : "ring-1 ring-sidebar-line hover:bg-surface-2",
      )}
    >
      {tile}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-slot="choice-title" className="flex items-center gap-1.5 text-ui-md font-semibold text-text">
          {title}
          {badge === undefined ? null : (
            <span data-testid="onboarding-workspace-suggested" className="flex h-4 items-center rounded bg-s3-fill-2 px-1.25 text-ui-xs font-semibold text-text-muted">
              {badge}
            </span>
          )}
        </span>
        <span className="truncate text-ui-sm text-text-muted">{meta}</span>
      </span>
      <span aria-hidden="true" className={cn("size-4 shrink-0 rounded-full", picked ? "border-5 border-text" : "border border-text-muted")} />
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
    <div data-testid="onboarding-step-workspace" className="flex flex-col gap-4">
      <div role="radiogroup" aria-label={STEP_COPY.workspace.title} className="flex flex-col gap-2">
        {match === null ? null : (
          <ChoiceCard
            choice="join"
            picked={picked === "join"}
            tile={<Avatar name={match.name} seed={match.domain} size="md" className="size-8.5 rounded-lg" />}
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
              <Icon name="account" size="md" />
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
              <Icon name="organization" size="md" />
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
  ...AGENT_NAMES,
  claude: "Claude Code",
  gemini: "Gemini CLI",
};

/** Where each agent is installed from (its maker's own page). */
const INSTALL_URL: Readonly<Partial<Record<DetectableAgent, string>>> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://github.com/openai/codex",
  gemini: "https://github.com/google-gemini/gemini-cli",
  antigravity: "https://antigravity.google",
  muse: "https://muse.ai",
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
const COPY_DEFAULT_FOR_NEW = "Default for new threads";
const COPY_DEFAULT_FOR_NEW_HINT = "Change it any time in the composer";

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
function useDetectedAgents(): { readonly agents: ReadonlyArray<DetectedAgent> | null; readonly round: number; readonly recheck: () => void } {
  const [agents, setAgents] = useState<ReadonlyArray<DetectedAgent> | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    void call((c) => c.DetectAgents({ refresh: round > 0 })).then((r) => {
      // A refusal (an older host): every agent shown as not found rather than checking forever.
      if (live) setAgents(r.ok ? r.value : DETECTABLE_AGENTS.map((id) => ({ id, found: false, path: null })));
    });
    return () => {
      live = false;
    };
  }, [round]);
  return { agents, round, recheck: () => setRound((n) => n + 1) };
}

type RunnableOnboardingAgent = AccountKind;
const isRunnableOnboardingAgent = (id: DetectableAgent): id is RunnableOnboardingAgent => RUNNABLE_AGENTS.has(id);

/**
 * The agents found on this Mac: Claude Code, Codex, Gemini CLI, Antigravity and Muse, each with its
 * real logo, its state and what to do next (sign in, install), then the default for new chats.
 */
export function AgentsStep() {
  const accounts = useAccounts();
  const detected = useDetectedAgents();
  const defaultModel = useDefaultModel();
  const claudeAdder = useAddAccount("claude", accounts ?? []);
  const codexAdder = useAddAccount("codex", accounts ?? []);
  const antigravityAdder = useAddAccount("antigravity", accounts ?? []);
  const museAdder = useAddAccount("muse", accounts ?? []);
  const adders: Readonly<Partial<Record<RunnableOnboardingAgent, ReturnType<typeof useAddAccount>>>> = {
    claude: claudeAdder,
    codex: codexAdder,
    antigravity: antigravityAdder,
    muse: museAdder,
  };
  const checkedRound = useRef<Set<string>>(new Set());
  // A fresh read on arrival: a login finished in a terminal while the step was away.
  useEffect(() => void refreshAccounts(), []);
  // Auto-check login status once per round for installed runnable agents whose accounts are still
  // `"unknown"` (e.g. fresh install where Claude Code / Codex / Antigravity is already signed in).
  useEffect(() => {
    if (detected.agents === null || accounts === null) return;
    for (const det of detected.agents) {
      if (!det.found || !isRunnableOnboardingAgent(det.id)) continue;
      const ofKind = accounts.filter((a) => a.kind === det.id);
      if (ofKind.some((a) => a.status === "ok")) continue;
      const target = ofKind.find((a) => a.isDefault && a.status === "unknown") ?? ofKind.find((a) => a.status === "unknown");
      if (target === undefined) continue;
      const key = `${detected.round}:${target.id}`;
      if (checkedRound.current.has(key)) continue;
      checkedRound.current.add(key);
      void call((c) => c.CheckAccountLogin({ accountId: target.id }));
    }
  }, [detected.agents, detected.round, accounts]);
  const accountsOf = (kind: RunnableOnboardingAgent) => (accounts ?? []).filter((a) => a.kind === kind);
  const claudeAccounts = accountsOf("claude");
  const foundOf = (id: DetectableAgent): boolean | null => detected.agents?.find((a) => a.id === id)?.found ?? (detected.agents === null ? null : false);
  const stateOf = (id: DetectableAgent): AgentState =>
    isRunnableOnboardingAgent(id)
      ? agentState(id, foundOf(id), accounts === null ? null : accountsOf(id).map((a) => a.status))
      : agentState(id, foundOf(id), null);
  const claudeState = stateOf("claude");
  const ready = claudeState === "ready";
  // The account to sign in: the default one, else the first; none yet → a new account.
  const toLogInOf = (kind: RunnableOnboardingAgent) => {
    const ofKind = accountsOf(kind);
    return ofKind.find((a) => a.isDefault && a.status !== "ok") ?? ofKind.find((a) => a.status !== "ok") ?? null;
  };
  const plan = planName((claudeAccounts.find((a) => a.isDefault && a.status === "ok") ?? claudeAccounts.find((a) => a.status === "ok"))?.identity?.plan);
  const anyAdderBusy = claudeAdder.busy || codexAdder.busy || antigravityAdder.busy || museAdder.busy;
  const adder = claudeAdder;
  const signIn = (kind: RunnableOnboardingAgent) => {
    const existing = toLogInOf(kind);
    if (existing !== null) {
      openAccountTerminal(existing.id, "login");
      pauseOnboarding();
      return;
    }
    // Steps aside for the login terminal; a refusal stays here, its reason shown.
    void adders[kind]?.add().then((made) => made && pauseOnboarding());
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
        <Chip
          data-testid={id === "claude" ? "onboarding-agents-status" : undefined}
          data-ready={id === "claude" ? "true" : undefined}
          icon={<Icon name="check" size="auto" className="size-3" />}
        >
          {COPY_READY}
        </Chip>
      );
    if (state === "needs-login" && isRunnableOnboardingAgent(id))
      return (
        <Button
          data-testid="onboarding-agent-login"
          variant="outline"
          size="compact"
          className="px-2.5 font-semibold"
          title={COPY_ADD_AGENT_HINT}
          disabled={anyAdderBusy}
          onClick={() => signIn(id)}
        >
          {toLogInOf(id) === null ? COPY_ADD_AGENT : COPY_LOG_IN}
        </Button>
      );
    if (state === "missing" || state === "absent")
      return (
        <Button data-testid="onboarding-agent-install" asChild variant="outline" size="compact" className="px-2.5 font-semibold">
          <a href={INSTALL_URL[id]} target="_blank" rel="noreferrer">
            {COPY_INSTALL}
          </a>
        </Button>
      );
    return null;
  };
  return (
    <div data-testid="onboarding-step-agents" className="flex flex-col gap-5">
      <Group>
        {DETECTABLE_AGENTS.filter((id) => !isMoreAgent(id) || foundOf(id) === true).map((id) => {
          const state = stateOf(id);
          const path = detected.agents?.find((a) => a.id === id)?.path ?? null;
          const trailing = action(id, state);
          return (
            <ListItem
              key={id}
              data-testid="onboarding-agent"
              data-agent={id}
              data-state={state}
              className={GROUP_ROW}
              icon={<AgentLogo agent={id} className="size-5 rounded-none bg-transparent" />}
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
      </Group>
      <Group>
        <div className="flex min-h-11 items-center gap-3 px-3.5 py-1.5" title={COPY_DEFAULT_FOR_NEW_HINT}>
          <span className="min-w-0 flex-1 text-ui-base text-text">{COPY_DEFAULT_FOR_NEW}</span>
          <Chip data-testid="onboarding-default-model" className="h-7 gap-1.5 rounded-md px-2.5 text-ui-sm text-text">
            <AgentLogoMark agent="claude" size="sm" />
            {defaultModel ?? AGENT_LABEL.claude}
          </Chip>
        </div>
      </Group>
      <div className="flex items-center justify-end gap-2">
        {(adder.error ?? codexAdder.error ?? antigravityAdder.error ?? museAdder.error) === null ? null : (
          <span data-testid="onboarding-agent-error" className="mr-auto text-ui-sm text-status-danger">
            {adder.error ?? codexAdder.error ?? antigravityAdder.error ?? museAdder.error}
          </span>
        )}
        <Button data-testid="onboarding-agent-refresh" variant="quiet" size="compact" onClick={recheck}>
          <Icon name="refresh" size="sm" />
          {COPY_CHECK_AGAIN}
        </Button>
      </div>
    </div>
  );
}

/** P8c: Terms, Privacy and Help under the sign-in screens (getaftermath.co pages, in the browser). */
export const LEGAL_LINKS = [
  { label: "Terms", href: "https://getaftermath.co/terms" },
  { label: "Privacy", href: "https://getaftermath.co/privacy" },
  { label: "Help", href: "https://getaftermath.co/help" },
] as const;

function LegalLinks() {
  return (
    <nav data-testid="onboarding-legal" aria-label="Terms, privacy and help" className="flex justify-center gap-4.5 text-ui-xs text-s3-muted">
      {LEGAL_LINKS.map((l) => (
        <a
          key={l.label}
          data-testid="onboarding-legal-link"
          href={l.href}
          target="_blank"
          rel="noreferrer noopener"
          className="rounded-sm outline-none hover:text-text hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {l.label}
        </a>
      ))}
    </nav>
  );
}

/**
 * Sign in with the Aftermath account (only shown when this build has an auth Worker): the sign-in
 * screens (Apple, Google, an email link); the frame's "Skip for now" leaves it.
 */
export function SignInStep({ options }: { readonly options: SignInOptions }) {
  return (
    <div data-testid="onboarding-step-sign-in" className="flex flex-col gap-6">
      <SignInScreens options={options} />
      <LegalLinks />
    </div>
  );
}
