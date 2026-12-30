import { type AccountKind, AGENT_NAMES, type AppSettings, MORE_AGENTS, type OnboardingPrefs, type RemoteHostState, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SettingRow } from "@/components/ui/field";
import { Icon, type IconName } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { useAccounts } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { openBoard, openDraft } from "@/dock/dock-store";
import { addLocalProject } from "@/shell/add-local-project";
import { insertIntoComposer } from "@/chat/composer";
import { cn } from "@/lib/utils";
import { targetOf } from "@/settings/appearance-section";
import { APPROVALS_HINT, APPROVALS_LABEL, ApprovalsControl } from "@/settings/approvals-control";
import { QrCode } from "@/settings/phone-pairing-qr";
import { useSignIn } from "@/settings/sign-in-section";
import { getTheme, setTheme, THEMES, useTheme } from "@/settings/theme";
import { OnboardingFrame, StepNav, useSignInOptions } from "./onboarding-frame";
import { useMachines } from "./onboarding-machines-projects";
import { machineGroups, pickedWorkspace, visibleSteps } from "./onboarding-model";
import { closeSummary } from "./onboarding-store";
import { Group, RingArt } from "./onboarding-ui";

/*
 * The end of desktop onboarding (UI v2: V2OnbPrefs, V2OnbPhone, V2OnbDone): a few preferences
 * (each one the same setting Settings shows), the phone, and a summary with first things to do.
 */

const COPY_SAVE_FAILED = "Could not save the change. Try again.";

// ---------------------------------------------------------------- Preferences

const COPY_THEME = "Theme";
const COPY_NOTIFY = "Notify me";
const COPY_NOTIFY_HINT = "When an agent needs you or a card is ready";
const COPY_COMPUTER = "Computer use";
const COPY_COMPUTER_OFF = "Agents ask per app the first time";
const COPY_COMPUTER_ON = "Agents ask per app the first time; macOS asks for its permissions";

/** The themes as small swatch cards: one radio group, one tab stop, arrows move the choice. */
function ThemeChoices() {
  const theme = useTheme();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = targetOf(
      e.key,
      THEMES.findIndex((t) => t.id === getTheme()),
    );
    if (next === undefined) return;
    e.preventDefault();
    setTheme(next.id);
    e.currentTarget.querySelector<HTMLElement>(`[data-theme-id="${next.id}"]`)?.focus();
  };
  return (
    <div className="flex flex-col gap-2.5">
      <span id="onboarding-theme-label" className="px-0.5 text-ui-base font-semibold text-text">
        {COPY_THEME}
      </span>
      <div role="radiogroup" aria-labelledby="onboarding-theme-label" onKeyDown={onKeyDown} className="flex flex-wrap gap-x-2.5 gap-y-3">
        {THEMES.map((t) => {
          const checked = t.id === theme;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              data-theme-id={t.id}
              data-testid={`onboarding-theme-${t.id}`}
              onClick={() => setTheme(t.id)}
              className="flex flex-col items-start gap-1.5 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span
                aria-hidden="true"
                className={cn("relative flex h-13 w-21 overflow-hidden rounded-lg", checked ? "ring-2 ring-text" : "ring-1 ring-sidebar-line")}
                style={{ background: t.swatch[0] }}
              >
                <span className="absolute top-2 bottom-2 left-2 w-3.5 rounded-xs" style={{ background: t.swatch[1] }} />
                <span className="absolute top-2.5 left-8 h-1 w-9 rounded-full" style={{ background: t.swatch[2] }} />
                <span className="absolute top-4.5 left-8 h-1 w-6 rounded-full opacity-60" style={{ background: t.swatch[2] }} />
              </span>
              <span data-slot="onboarding-row-title" className={cn("text-ui-sm", checked ? "text-text" : "text-text-muted")}>
                {t.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Preferences: the theme, how new chats ask for approval, notifications, and computer use (off
 * until turned on). Each applies at once and is the same setting Settings shows.
 */
export function PrefsStep({ settings }: { readonly settings: AppSettings }) {
  const [error, setError] = useState<string | null>(null);
  const saved = (ok: boolean) => setError(ok ? null : COPY_SAVE_FAILED);
  const setNotify = (enabled: boolean) => void call((c) => c.UpdateSettings({ notify: { ...settings.notify, enabled } })).then((r) => saved(r.ok));
  const setComputer = (claudeUsesApps: boolean) =>
    void call((c) => c.UpdateSettings({ computer: { claudeUsesApps } })).then((r) => {
      saved(r.ok);
      // Turned on: now (and only now) macOS is asked, as Settings › Computer use does.
      if (r.ok && claudeUsesApps) void call((c) => c.ComputerPermissions({ ask: true }));
    });
  const computerOn = settings.computer.claudeUsesApps;
  return (
    <div data-testid="onboarding-step-prefs" className="flex flex-col gap-5">
      <ThemeChoices />
      <Group>
        <SettingRow label={APPROVALS_LABEL} hint={APPROVALS_HINT}>
          <ApprovalsControl sandbox={settings.sandbox} onSaved={saved} />
        </SettingRow>
        <SettingRow label={COPY_NOTIFY} hint={COPY_NOTIFY_HINT}>
          <Switch data-testid="onboarding-notify" data-checked={settings.notify.enabled ? "true" : "false"} checked={settings.notify.enabled} onCheckedChange={setNotify} />
        </SettingRow>
        <SettingRow label={COPY_COMPUTER} hint={computerOn ? COPY_COMPUTER_ON : COPY_COMPUTER_OFF}>
          <Switch data-testid="onboarding-computer" data-checked={computerOn ? "true" : "false"} checked={computerOn} onCheckedChange={setComputer} />
        </SettingRow>
      </Group>
      {error === null ? null : (
        <span data-testid="onboarding-prefs-failed" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Phone

/** Baked in at build time (`AFTERMATH_IPHONE_APP_URL`, apps/web/vite.config.ts); absent in unit tests. */
declare const __AFTERMATH_IPHONE_APP_URL__: string | undefined;
const IPHONE_APP_URL = typeof __AFTERMATH_IPHONE_APP_URL__ === "string" && __AFTERMATH_IPHONE_APP_URL__ !== "" ? __AFTERMATH_IPHONE_APP_URL__ : null;

const COPY_SCAN_APP = "Scan to get Aftermath for iPhone";
const COPY_GET_APP = "Install Aftermath on your iPhone";
const COPY_APP_QR = "Aftermath for iPhone";
const COPY_OPEN_LINK = "Open link";
const COPY_SAME_ACCOUNT = (who: string) => `Sign in as ${who}. This Mac appears`;
const COPY_SIGN_IN_HERE_FIRST = "Sign in on this Mac first, then on your iPhone with the same account";
const COPY_NOT_CONNECTED = "This Mac is signed in without your Aftermath account. Connect it in Settings › Accounts";
const COPY_REMOTE_OFF = "Turn on remote access so your phone can reach this Mac";
const COPY_TURN_ON = "Turn on remote access";
const COPY_SIGN_IN = "Sign in";
const COPY_PAIR = "No account on the phone? Pair with a code instead";
const COPY_PAIR_SCAN = "Scan this code from the iPhone app. It pairs this Mac while setup is open";
const COPY_PAIR_SIGN_IN_FIRST = "Pairing needs this Mac's owner signed in: sign in (or add a passkey in Settings › Accounts) first";
const COPY_SHOW_CODE = "Show pairing code";
const COPY_REMOTE_FAILED = "Could not turn on remote access. Try again, or do it in Settings › Remote access.";
const COPY_QR_FAILED = "Could not open pairing. Try again.";

/** One numbered instruction beside the code, with what to do about it under its words. */
function PhoneLine({ n, children, action, ...props }: { readonly n: number; readonly children: ReactNode; readonly action?: ReactNode } & { readonly "data-testid"?: string; readonly "data-ready"?: string }) {
  return (
    <div className="flex items-start gap-2.5" {...props}>
      <span aria-hidden="true" className="flex size-5.5 shrink-0 items-center justify-center rounded-sm bg-s3-fill font-mono text-ui-xs text-text">
        {n}
      </span>
      <div className="flex min-w-0 flex-col items-start gap-2 pt-0.5">
        <span data-slot="onboarding-row-title" className="text-ui-base text-text">
          {children}
        </span>
        {action}
      </div>
    </div>
  );
}

/**
 * The phone: a code to scan for the iPhone app, then signing in with the same account (this Mac
 * appears there by itself), or, with no account on the phone, a pairing code shown in its place.
 */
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
  const showCode = () =>
    run(async () => {
      if (!(await turnOn())) return;
      const r = await call((c) => c.OpenPairingWindow({ phone: true }));
      if (r.ok) opened.current = true;
      else setFailed(COPY_QR_FAILED);
    });
  const phoneUrl = host?.pairing?.phoneUrl;
  const accountReady = state.signedIn && options.accountConnected;
  const who = state.email ?? state.name ?? "you";

  // The code on the left: the pairing code once asked for, else the app's download link.
  const code =
    phoneUrl !== undefined ? (
      <QrCode data-testid="remote-phone-qr" url={phoneUrl} label={COPY_PAIR} className="size-39 rounded-card p-2" />
    ) : IPHONE_APP_URL !== null ? (
      <QrCode data-testid="onboarding-phone-app-qr" url={IPHONE_APP_URL} label={COPY_APP_QR} className="size-39 rounded-card p-2" />
    ) : (
      <span aria-hidden="true" className="flex size-39 shrink-0 items-center justify-center rounded-card bg-s3-fill text-text-muted">
        <Icon name="phone" size="lg" weight="duotone" />
      </span>
    );

  let n = 0;
  return (
    <div data-testid="onboarding-step-phone" className="flex flex-col gap-5">
      <div className="flex items-center gap-7">
        {code}
        <div className="flex min-w-0 flex-col gap-4">
          <PhoneLine
            n={++n}
            data-testid="onboarding-phone-download"
            action={
              IPHONE_APP_URL === null ? undefined : (
                <Button asChild variant="quiet" size="compact">
                  <a data-testid="onboarding-phone-download-link" href={IPHONE_APP_URL} target="_blank" rel="noreferrer">
                    <Icon name="external" size="sm" />
                    {COPY_OPEN_LINK}
                  </a>
                </Button>
              )
            }
          >
            {IPHONE_APP_URL === null ? COPY_GET_APP : COPY_SCAN_APP}
          </PhoneLine>
          {options.account ? (
            <PhoneLine
              n={++n}
              data-testid="onboarding-phone-account"
              data-ready={accountReady ? "true" : "false"}
              action={
                !state.signedIn && onSignIn !== null ? (
                  <Button data-testid="onboarding-phone-go-sign-in" variant="outline" size="compact" className="font-semibold" onClick={onSignIn}>
                    {COPY_SIGN_IN}
                  </Button>
                ) : accountReady && !on ? (
                  <Button data-testid="onboarding-phone-remote-on" variant="outline" size="compact" className="font-semibold" disabled={busy || host === null} onClick={() => run(async () => void (await turnOn()))}>
                    {COPY_TURN_ON}
                  </Button>
                ) : undefined
              }
            >
              {!state.signedIn ? COPY_SIGN_IN_HERE_FIRST : !options.accountConnected ? COPY_NOT_CONNECTED : on ? COPY_SAME_ACCOUNT(who) : COPY_REMOTE_OFF}
            </PhoneLine>
          ) : null}
          <PhoneLine
            n={++n}
            data-testid="onboarding-phone-qr-row"
            action={
              phoneUrl !== undefined ? (
                <code data-testid="remote-phone-url" className="select-all break-all font-mono text-ui-xs text-text-muted">
                  {phoneUrl}
                </code>
              ) : state.signedIn ? (
                <Button data-testid="onboarding-phone-qr-show" variant="outline" size="compact" className="font-semibold" disabled={busy || host === null} onClick={showCode}>
                  {COPY_SHOW_CODE}
                </Button>
              ) : (
                <span className="text-ui-sm text-text-muted">{COPY_PAIR_SIGN_IN_FIRST}</span>
              )
            }
          >
            {phoneUrl !== undefined ? COPY_PAIR_SCAN : COPY_PAIR}
          </PhoneLine>
        </div>
      </div>
      {failed === null ? null : (
        <span data-testid="onboarding-phone-failed" className="text-ui-sm text-status-danger">
          {failed}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Done

const COPY_DONE_TITLE = "You are set";
const COPY_SET_UP = "Set up";
const COPY_TRY_FIRST = "Try first";
const COPY_OPEN_BOARD = "Open the board";
const COPY_START_CHAT = "Start a thread";
const COPY_ADD_PROJECT = "Add a project";
const COPY_WORKSPACE = "Workspace";
const COPY_AGENTS = "Agents";
const COPY_MACHINES = "Machines";
const COPY_PROJECTS = "Projects";
const WORKSPACE_LINE = {
  join: "Joining your organization",
  personal: "Just me",
  create: "A new organization",
} as const;
const COPY_NO_AGENT = "None signed in yet";
const COPY_THIS_MAC = "This Mac";
const COPY_CLOUD = "Cloud";
const COPY_PROJECTS_ADDED = (n: number) => (n === 0 ? "None yet" : `${n} added`);
const STARTERS = (name: string): ReadonlyArray<string> => [`Explain how ${name} is built`, `Find a small bug in ${name} and fix it`, `Suggest the first cards for the ${name} board`];

/** One row of the summary: its icon, its name, what is set, and a check when it is in place. */
function SummaryLine({ icon, label, ok, children }: { readonly icon: IconName; readonly label: string; readonly ok: boolean; readonly children: ReactNode }) {
  return (
    <div role="listitem" data-testid="onboarding-summary-line" data-ok={ok ? "true" : "false"} className="flex h-10 items-center gap-2.5 px-3.5 text-ui-base">
      <Icon name={icon} size="md" className="text-text-muted" />
      <span className="w-23 shrink-0 text-text-muted">{label}</span>
      <span className="min-w-0 flex-1 truncate text-text">{children}</span>
      {ok ? <Icon name="check" size="md" className="text-text-muted" /> : <span aria-hidden="true" className="mx-1.5 size-1.5 rounded-full bg-text-muted" />}
    </div>
  );
}

/**
 * After Finish, in the setup's own frame (every step ticked): what is set up, a few first chats
 * to try (in the first project), and the way in: a new chat or the board (or adding a project
 * when there is none). Any of them, Escape or a click outside closes it; it is shown once, right
 * after the last step.
 */
export function DoneDialog({ prefs }: { readonly prefs: OnboardingPrefs }) {
  const workspace = useWorkspace();
  const accounts = useAccounts();
  const machines = useMachines();
  const options = useSignInOptions("done");
  const { state } = useSignIn();
  const accountSignIn = options?.account === true;
  const listed = visibleSteps(accountSignIn).filter((s) => s !== "welcome" && s !== "sign-in");
  const projects = workspace?.projects ?? [];
  const first = projects[0]?.project ?? null;
  const readyOf = (kind: AccountKind) => (accounts ?? []).some((a) => a.kind === kind && a.status === "ok");
  const agents = [
    ...(readyOf("claude") ? ["Claude Code"] : []),
    ...(readyOf("codex") ? ["Codex"] : []),
    ...(readyOf("antigravity") ? ["Antigravity"] : []),
    ...(readyOf("muse") ? ["Muse"] : []),
    ...MORE_AGENTS.filter(readyOf).map((kind) => AGENT_NAMES[kind]),
  ];
  const { others, cloud } = machineGroups(machines ?? []);
  const where = [COPY_THIS_MAC, ...others.filter((m) => m.connected).map((m) => m.name), ...(cloud.length > 0 ? [COPY_CLOUD] : [])];

  const chat = (text?: string) => {
    closeSummary();
    if (first === null) return;
    const panelId = openDraft(first.id, { focusComposer: true });
    if (panelId !== null && text !== undefined) insertIntoComposer(panelId, text);
  };

  return (
    <OnboardingFrame testId="onboarding-done" onClose={closeSummary}>
      <StepNav steps={listed} accountSignIn={accountSignIn} stateOf={(s) => (s !== "sign-in" || state.signedIn ? "past" : "next")} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-7 py-10">
        <div className="m-auto flex w-full max-w-115 flex-col items-center gap-3.5">
          <RingArt icon="done" />
          <DialogTitle className="mt-1 text-ui-moment leading-(--line-height-ui-moment) font-semibold text-text">{COPY_DONE_TITLE}</DialogTitle>
          <DialogDescription className="sr-only">{COPY_SET_UP}</DialogDescription>
          <Group data-testid="onboarding-summary" role="list" aria-label={COPY_SET_UP} className="mt-1 w-full">
            <SummaryLine icon="organization" label={COPY_WORKSPACE} ok>
              {WORKSPACE_LINE[pickedWorkspace(prefs.workspace, null)]}
            </SummaryLine>
            <SummaryLine icon="agent" label={COPY_AGENTS} ok={agents.length > 0}>
              {agents.length === 0 ? COPY_NO_AGENT : agents.join(", ")}
            </SummaryLine>
            <SummaryLine icon="computer" label={COPY_MACHINES} ok>
              {where.join(", ")}
            </SummaryLine>
            <SummaryLine icon="folder" label={COPY_PROJECTS} ok={projects.length > 0}>
              {COPY_PROJECTS_ADDED(projects.length)}
            </SummaryLine>
          </Group>
          {first === null ? null : (
            <div className="mt-2.5 flex w-full flex-col gap-0.5">
              <span className="px-3 pb-1 text-ui-sm font-medium text-text-muted">{COPY_TRY_FIRST}</span>
              {STARTERS(first.name).map((text) => (
                <button
                  key={text}
                  type="button"
                  data-testid="onboarding-starter"
                  onClick={() => chat(text)}
                  className="flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-ui-base text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Icon name="chat" size="md" className="text-text-muted" />
                  <span className="min-w-0 flex-1 truncate">{text}</span>
                  <Icon name="arrowRight" size="sm" className="text-text-muted" />
                </button>
              ))}
            </div>
          )}
          <div className="mt-2.5 flex w-full items-center gap-2">
            {first === null ? (
              <Button
                data-testid="onboarding-done-add-project"
                variant="primary"
                className="h-9.5 flex-1 rounded-md font-semibold"
                onClick={() => {
                  closeSummary();
                  addLocalProject(true);
                }}
              >
                <Icon name="folderAdd" size="sm" />
                {COPY_ADD_PROJECT}
              </Button>
            ) : (
              <>
                <Button data-testid="onboarding-done-chat" variant="primary" className="h-9.5 flex-1 rounded-md font-semibold" onClick={() => chat()}>
                  {COPY_START_CHAT}
                </Button>
                <Button
                  data-testid="onboarding-done-board"
                  variant="outline"
                  className="h-9.5 rounded-md px-4 font-semibold"
                  onClick={() => {
                    closeSummary();
                    openBoard(first.id);
                  }}
                >
                  {COPY_OPEN_BOARD}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </OnboardingFrame>
  );
}
