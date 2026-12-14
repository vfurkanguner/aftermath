import { type AppSettings, type OnboardingPrefs, type RemoteHostState, type SignInOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Illustration } from "@/components/ui/illustration";
import { Separator } from "@/components/ui/separator";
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
import { closeSummary } from "./onboarding-store";

/*
 * The end of desktop onboarding (UI v2: V2OnbPrefs, V2OnbPhone, V2OnbDone): a few preferences
 * (each one the same setting Settings shows), the phone, and a summary with first things to do.
 */

const COPY_SAVE_FAILED = "Could not save the change. Try again.";

// ---------------------------------------------------------------- Preferences

const COPY_THEME = "Theme";
const COPY_NOTIFY = "Notify me";
const COPY_NOTIFY_HINT = "When an agent needs you or a card is ready to merge";
const COPY_COMPUTER = "Computer use";
const COPY_COMPUTER_OFF = "Off. Agents ask for each app the first time they need it";
const COPY_COMPUTER_ON = "On. Agents ask for each app the first time they need it; macOS asks for its permissions";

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
    <div className="flex flex-col gap-3">
      <span id="onboarding-theme-label" className="text-ui-sm font-medium text-text">
        {COPY_THEME}
      </span>
      <div role="radiogroup" aria-labelledby="onboarding-theme-label" onKeyDown={onKeyDown} className="flex flex-wrap gap-3">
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
              className="flex flex-col items-center gap-2 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span
                aria-hidden="true"
                className={cn("relative flex h-12.5 w-18 overflow-hidden rounded-lg", checked ? "ring-2 ring-tint" : "ring-1 ring-border")}
                style={{ background: t.swatch[0] }}
              >
                <span className="absolute top-2 bottom-2 left-2 w-4 rounded-sm" style={{ background: t.swatch[1] }} />
                <span className="absolute top-3 left-8 h-1.5 w-8 rounded-full" style={{ background: t.swatch[2] }} />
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
    <div data-testid="onboarding-step-prefs" className="flex flex-col gap-6">
      <ThemeChoices />
      <Separator />
      <div className="-mx-4 flex flex-col">
        <SettingRow label={APPROVALS_LABEL} hint={APPROVALS_HINT}>
          <ApprovalsControl sandbox={settings.sandbox} onSaved={saved} />
        </SettingRow>
        <SettingRow label={COPY_NOTIFY} hint={COPY_NOTIFY_HINT}>
          <Switch data-testid="onboarding-notify" data-checked={settings.notify.enabled ? "true" : "false"} checked={settings.notify.enabled} onCheckedChange={setNotify} />
        </SettingRow>
        <SettingRow label={COPY_COMPUTER} hint={computerOn ? COPY_COMPUTER_ON : COPY_COMPUTER_OFF}>
          <Switch data-testid="onboarding-computer" data-checked={computerOn ? "true" : "false"} checked={computerOn} onCheckedChange={setComputer} />
        </SettingRow>
      </div>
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
      <span aria-hidden="true" className="flex size-5.5 shrink-0 items-center justify-center rounded-sm bg-surface-2 font-mono text-ui-xs text-text">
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
      <QrCode data-testid="remote-phone-qr" url={phoneUrl} label={COPY_PAIR} className="p-2" />
    ) : IPHONE_APP_URL !== null ? (
      <QrCode data-testid="onboarding-phone-app-qr" url={IPHONE_APP_URL} label={COPY_APP_QR} className="p-2" />
    ) : (
      <span aria-hidden="true" className="flex size-44 shrink-0 items-center justify-center rounded-md bg-surface-2 text-text-muted">
        <Icon name="phone" size="lg" />
      </span>
    );

  let n = 0;
  return (
    <div data-testid="onboarding-step-phone" className="flex flex-col gap-6">
      <div className="flex items-center gap-8">
        {code}
        <div className="flex min-w-0 flex-col gap-4">
          <PhoneLine
            n={++n}
            data-testid="onboarding-phone-download"
            action={
              IPHONE_APP_URL === null ? undefined : (
                <Button asChild variant="ghost" size="sm">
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
                  <Button data-testid="onboarding-phone-go-sign-in" variant="outline" size="sm" onClick={onSignIn}>
                    {COPY_SIGN_IN}
                  </Button>
                ) : accountReady && !on ? (
                  <Button data-testid="onboarding-phone-remote-on" variant="outline" size="sm" disabled={busy || host === null} onClick={() => run(async () => void (await turnOn()))}>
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
                <Button data-testid="onboarding-phone-qr-show" variant="outline" size="sm" disabled={busy || host === null} onClick={showCode}>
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
const COPY_ON_THE_LEFT = "Your projects are on the left.";
const COPY_ADD_ONE = "Add a project from the sidebar to start.";
const COPY_AGENTS_READY = "Your agents are ready.";
const COPY_START_WITH = "Start with";
const COPY_OPEN_BOARD = "Open the board";
const COPY_START_CHAT = "Start a chat";
const COPY_ADD_PROJECT = "Add a project";
const WORKSPACE_LINE = {
  join: "Joining your organization",
  personal: "Just me · boards stay on this Mac",
  create: "An organization to create",
} as const;
const COPY_CLAUDE_READY = "Claude Code ready";
const COPY_CLAUDE_NOT_READY = "Claude Code not signed in yet";
const COPY_THIS_MAC = "Agents run on this Mac";
const COPY_PROJECTS = (n: number) => (n === 0 ? "No project yet" : n === 1 ? "1 project added" : `${n} projects added`);
const STARTERS = (name: string): ReadonlyArray<string> => [`Explain how ${name} is built`, `Find a small bug in ${name} and fix it`, `Suggest the first cards for the ${name} board`];

/** One line of the summary: a check when it is in place, a quiet dot when it is still to do. */
function SummaryLine({ ok, children }: { readonly ok: boolean; readonly children: ReactNode }) {
  return (
    <span data-testid="onboarding-summary-line" data-ok={ok ? "true" : "false"} className="flex items-center gap-3 text-ui-base text-text">
      <span
        aria-hidden="true"
        className={cn("flex size-5 shrink-0 items-center justify-center rounded-full", ok ? "bg-status-success-bg text-status-success" : "bg-surface-2 text-text-muted")}
      >
        {ok ? <Icon name="check" size="sm" className="size-3" /> : <span className="size-1.5 rounded-full bg-current" />}
      </span>
      {children}
    </span>
  );
}

/**
 * After Finish: what is set up, a few first chats to start with (in the first project), and the
 * way in: its board or a new chat (or adding a project when there is none). Any of them, Escape
 * or a click outside closes it; it is shown once, right after the last step.
 */
export function DoneDialog({ prefs }: { readonly prefs: OnboardingPrefs }) {
  const workspace = useWorkspace();
  const accounts = useAccounts();
  const { state } = useSignIn();
  const projects = workspace?.projects ?? [];
  const first = projects[0]?.project ?? null;
  const claudeReady = (accounts ?? []).some((a) => a.kind === "claude" && a.status === "ok");
  const firstName = state.signedIn ? (state.name?.split(" ")[0] ?? null) : null;
  const lead = [first === null ? COPY_ADD_ONE : COPY_ON_THE_LEFT, ...(claudeReady ? [COPY_AGENTS_READY] : [])].join(" ");

  const chat = (text?: string) => {
    closeSummary();
    if (first === null) return;
    const panelId = openDraft(first.id, { focusComposer: true });
    if (panelId !== null && text !== undefined) insertIntoComposer(panelId, text);
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeSummary())}>
      <DialogContent
        data-testid="onboarding-done"
        showCloseButton={false}
        className="flex max-h-[90dvh] w-140 max-w-[94vw] flex-col items-center gap-6 overflow-y-auto rounded-xl border-border bg-bg p-10 text-center sm:max-w-[94vw]"
      >
        <Illustration name="allDone" size="sm" />
        <div className="flex flex-col gap-2">
          <DialogTitle className="text-ui-headline leading-(--line-height-ui-headline) font-semibold text-text">{COPY_DONE_TITLE}</DialogTitle>
          <DialogDescription className="text-ui-base text-text-muted">{firstName === null ? lead : `${firstName}, ${lead.charAt(0).toLowerCase()}${lead.slice(1)}`}</DialogDescription>
        </div>
        <div data-testid="onboarding-summary" className="flex flex-col items-start gap-2.5 rounded-card bg-surface px-5 py-4 text-left ring-1 ring-border">
          {prefs.workspace === undefined ? null : <SummaryLine ok>{WORKSPACE_LINE[prefs.workspace]}</SummaryLine>}
          <SummaryLine ok={claudeReady}>{claudeReady ? COPY_CLAUDE_READY : COPY_CLAUDE_NOT_READY}</SummaryLine>
          <SummaryLine ok>{COPY_THIS_MAC}</SummaryLine>
          <SummaryLine ok={projects.length > 0}>{COPY_PROJECTS(projects.length)}</SummaryLine>
        </div>
        {first === null ? null : (
          <div className="flex flex-col items-center gap-2.5">
            <span className="text-ui-sm text-text-muted">{COPY_START_WITH}</span>
            <div className="flex flex-wrap justify-center gap-2">
              {STARTERS(first.name).map((text) => (
                <Button key={text} data-testid="onboarding-starter" variant="outline" size="compact" className="rounded-full px-3" onClick={() => chat(text)}>
                  {text}
                </Button>
              ))}
            </div>
          </div>
        )}
        <div className="flex gap-3">
          {first === null ? (
            <Button
              data-testid="onboarding-done-add-project"
              variant="default"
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
              <Button
                data-testid="onboarding-done-board"
                variant="outline"
                onClick={() => {
                  closeSummary();
                  openBoard(first.id);
                }}
              >
                {COPY_OPEN_BOARD}
              </Button>
              <Button data-testid="onboarding-done-chat" variant="default" onClick={() => chat()}>
                {COPY_START_CHAT}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
