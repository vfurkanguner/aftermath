import { IS_MAC } from "@/lib/os";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { refreshAccounts, useAccounts, useAppSettings } from "@/data/accounts";
import { cn } from "@/lib/utils";
import { MachinesSection } from "@/machines/machines-section";
import { PairedHostsSection } from "@/remote/paired-hosts";
import { isRemoteWindow } from "@/remote/remote-config";
import { AccountsSection } from "./accounts-section";
import { AgentCliSection } from "./agent-cli-section";
import { AgentAccountSection } from "./agent-account-section";
import { AppearanceSection } from "./appearance-section";
import { BackgroundSection } from "./background-section";
import { BrowserSection } from "./browser-section";
import { ComputerSection } from "./computer-section";
import { SessionSearchSection } from "./session-search-section";
import { DeviceSection } from "./device-section";
import { DictationSection } from "./dictation-section";
import { KeysSection } from "./keys-section";
import { McpServersSection } from "./mcp-servers-section";
import { NotificationsSection } from "./notifications-section";
import { OutsideSection } from "./outside-section";
import { PowerSection } from "./power-section";
import { AttachmentsSection } from "./attachments-section";
import { RemoteAccessSection } from "./remote-access-section";
import { SandboxSection } from "./sandbox-section";
import { SetupSection } from "./setup-section";
import { SETTINGS_TABS, type SettingsTabId, selectSettingsTab } from "./settings-store";
import { GitAccountsSection } from "./git-accounts-section";
import { SignInSection } from "./sign-in-section";
import { ChatSection } from "./chat-section";
import { OrganizationSection } from "./organization-section";
import { TeamPolicyProvider, UpdateRequiredNote } from "./managed";

type TabMeta = {
  readonly label: string;
  readonly icon: IconName;
  /** Shown in this Mac's window only: a host's window has no such settings. */
  readonly localOnly: boolean;
  /** Listed in a host's window only: on this Mac, Accounts has it. */
  readonly hostOnly?: true;
};

const TAB_META: Record<SettingsTabId, TabMeta> = {
  general: { label: "General", icon: "settings", localOnly: false },
  appearance: { label: "Appearance", icon: "theme", localOnly: false },
  // AFT-530: the suggested next message in the composer (a host's own setting).
  chat: { label: "Threads", icon: "chat", localOnly: false },
  voice: { label: "Voice", icon: "mic", localOnly: true },
  sandbox: { label: "Sandbox", icon: "trusted", localOnly: false },
  device: { label: "Device", icon: "phone", localOnly: false },
  browser: { label: "Browser", icon: "web", localOnly: false },
  // This Mac's apps and macOS permissions: the owner's own window only.
  computer: { label: "Computer use", icon: "monitor", localOnly: true },
  // This Mac's own agent transcripts, indexed on this Mac only: the owner's own window only.
  sessionSearch: { label: "Agent Session Search", icon: "history", localOnly: true },
  // Commands that run on this Mac and their Keychain secrets: the owner's own window only.
  mcp: { label: "MCP servers", icon: "mcp", localOnly: true },
  // The owner's keys to other services, for the bots: the owner's own window only.
  keys: { label: "Keys", icon: "key", localOnly: true },
  // Settings › Organization: this Mac's Aftermath account in its organizations.
  org: { label: "Organization", icon: "organization", localOnly: true },
  accounts: { label: "Accounts", icon: "accounts", localOnly: true },
  // How a host's own agents sign in; this Mac's are rows of Accounts.
  agent: { label: "Agent account", icon: "key", localOnly: false, hostOnly: true },
  // Cloud 2: every machine this Mac can use (its own list and connections).
  machines: { label: "Machines", icon: "computer", localOnly: true },
  remote: { label: "Remote access", icon: "remote", localOnly: true },
  // Agents that do not run in the app, on this Mac: its own window lets them in.
  outside: { label: "Outside agents", icon: "agent", localOnly: true },
};

/** Apple's speech recogniser, and the helper app that uses other Mac apps. */
const MAC_ONLY: ReadonlySet<SettingsTabId> = new Set(["voice", "computer"]);

const tabDomId = (tab: SettingsTabId): string => `settings-tab-${tab}`;
const PANEL_DOM_ID = "settings-tabpanel";

export function SettingsBody({ requested }: { readonly requested: SettingsTabId }) {
  const settings = useAppSettings();
  const accounts = useAccounts();
  // The shared accounts list may be older than a file changed on disk: read it afresh on open.
  useEffect(() => {
    if (!isRemoteWindow()) void refreshAccounts();
  }, []);
  // A host's window shows the host's shared settings only: accounts, sign-in, remote access and
  // pairing, this Mac's microphone and its sleep are host-only.
  const remote = isRemoteWindow();
  const tabs = SETTINGS_TABS.filter((t) => (IS_MAC || !MAC_ONLY.has(t)) && (remote ? !TAB_META[t].localOnly : TAB_META[t].hostOnly !== true || t === requested));
  const tab = tabs.includes(requested) ? requested : "general";
  const ready = settings !== null && (remote || accounts !== null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const at = tabs.indexOf(tab);
    const next =
      e.key === "ArrowDown"
        ? tabs[(at + 1) % tabs.length]
        : e.key === "ArrowUp"
          ? tabs[(at - 1 + tabs.length) % tabs.length]
          : e.key === "Home"
            ? tabs[0]
            : e.key === "End"
              ? tabs[tabs.length - 1]
              : undefined;
    if (next === undefined) return;
    e.preventDefault();
    selectSettingsTab(next);
    listRef.current?.querySelector<HTMLElement>(`#${tabDomId(next)}`)?.focus();
  };

  const loading = <div className="py-10 text-center text-ui-base text-text-muted">Loading…</div>;
  const content: Record<SettingsTabId, () => ReactNode> = {
    general: () =>
      settings === null ? (
        loading
      ) : (
        <>
          {remote ? null : <UpdateRequiredNote policy={settings.policy} />}
          <NotificationsSection notify={settings.notify} />
          {/* AFT-657: this Mac's menu bar (elsewhere the tray), and only in the desktop app. */}
          {remote || window.aftermathShell === undefined ? null : <BackgroundSection background={settings.background} />}
          {/* The host's upload caps: set on the host itself. */}
          {remote ? null : <AttachmentsSection attachments={settings.attachments} />}
          {/* This Mac's sleep: a host's window does not keep the host awake from here. */}
          {remote ? null : <PowerSection power={settings.power} keepingAwake={settings.keepingAwake} />}
          {/* This Mac's own setup: a host's window never runs it. */}
          {remote ? null : <SetupSection onboarding={settings.onboarding} />}
        </>
      ),
    appearance: () => <AppearanceSection />,
    chat: () => (settings === null ? loading : <ChatSection chat={settings.chat} />),
    voice: () => <DictationSection />,
    sandbox: () =>
      settings === null ? loading : <SandboxSection sandbox={settings.sandbox} issues={settings.sandboxPathIssues} />,
    device: () => (settings === null ? loading : <DeviceSection device={settings.device} />),
    browser: () => (settings === null ? loading : <BrowserSection browser={settings.browser} />),
    computer: () => (settings === null ? loading : <ComputerSection computer={settings.computer} />),
    sessionSearch: () => (settings === null ? loading : <SessionSearchSection prefs={settings.sessionSearch} />),
    mcp: () => <McpServersSection />,
    keys: () => <KeysSection />,
    accounts: () => (
      <>
        {/* UI 13: who owns this Mac first, then the agents' own logins. */}
        <SignInSection />
        <AccountsSection accounts={accounts} />
        {remote ? null : <GitAccountsSection />}
        {/* This Mac's own tools: set on the host itself. */}
        {remote || settings === null ? null : <AgentCliSection prefs={settings.agentCli} status={settings.agentCliStatus} />}
      </>
    ),
    org: () => <OrganizationSection policy={settings?.policy} />,
    agent: () => <AgentAccountSection />,
    machines: () => <MachinesSection />,
    remote: () => (
      <>
        <RemoteAccessSection />
        <PairedHostsSection />
      </>
    ),
    outside: () => (settings === null ? loading : <OutsideSection prefs={settings.outside} />),
  };

  const { label: title } = TAB_META[tab];
  // UI v3 (`SettingsSheetSlack`): one header across the sheet (the tab's name, Close), the tab list
  // on the side tone below it, the tab's sections beside it. The header comes after the list in
  // the DOM, so Tab walks list → Close → page; the grid draws it on top.
  return (
    <DialogContent
      data-testid="settings-panel"
      data-state={ready ? "ready" : "loading"}
      data-tab={tab}
      aria-describedby={undefined}
      showCloseButton={false}
      className="grid h-160 max-h-[90dvh] w-225 max-w-[94vw] grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden rounded-dialog border-sidebar-line bg-bg p-0 sm:max-w-[94vw]"
    >
      <nav aria-label="Settings sections" className="col-start-1 row-start-2 flex min-h-0 w-55 flex-col overflow-y-auto border-r border-sidebar-line bg-s3-side px-2.5 py-3">
        <div
          ref={listRef}
          role="tablist"
          aria-orientation="vertical"
          aria-label="Settings"
          onKeyDown={onListKeyDown}
          className="flex flex-col gap-px"
        >
          {tabs.map((t) => {
            const { label, icon } = TAB_META[t];
            const selected = t === tab;
            return (
              <button
                key={t}
                id={tabDomId(t)}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={PANEL_DOM_ID}
                tabIndex={selected ? 0 : -1}
                data-testid="settings-tab"
                data-tab={t}
                onClick={() => selectSettingsTab(t)}
                className={cn(
                  "flex h-7.5 shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-ui-base text-text outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) focus-visible:ring-3 focus-visible:ring-ring/50",
                  selected ? "bg-s3-fill-2" : "hover:bg-s3-fill",
                )}
              >
                <Icon name={icon} size="sm" className="text-s3-muted" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      </nav>
      <header className="col-span-2 col-start-1 row-start-1 flex h-14 items-center justify-between gap-2.5 border-b border-sidebar-line pr-3.5 pl-6">
        <DialogTitle className="min-w-0 truncate text-ui-headline font-bold text-text">{title}</DialogTitle>
        <DialogClose
          data-testid="settings-close"
          aria-label="Close settings"
          className="inline-flex size-7.5 items-center justify-center rounded-md text-s3-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Icon name="close" size="md" />
        </DialogClose>
      </header>
      {/* `key`: a tab switch starts scrolled to the top. */}
      <div
        key={tab}
        id={PANEL_DOM_ID}
        role="tabpanel"
        aria-labelledby={tabDomId(tab)}
        className="col-start-2 row-start-2 min-h-0 overflow-y-auto"
      >
        <div className="flex flex-col gap-8 px-8 pt-7 pb-12">
          <TeamPolicyProvider policy={settings?.policy}>{content[tab]()}</TeamPolicyProvider>
        </div>
      </div>
    </DialogContent>
  );
}
