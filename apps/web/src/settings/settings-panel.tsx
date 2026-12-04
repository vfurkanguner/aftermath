import type { DockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useAccounts, useAppSettings } from "@/data/accounts";
import { AccountsSection } from "./accounts-section";
import { AppearanceSection } from "./appearance-section";
import { DeviceSection } from "./device-section";
import { PowerSection } from "./power-section";
import { DictationSection } from "./dictation-section";
import { NotificationsSection } from "./notifications-section";
import { SandboxSection } from "./sandbox-section";
import { SignInSection } from "./sign-in-section";
import { RemoteAccessSection } from "./remote-access-section";
import { PairedHostsSection } from "@/remote/paired-hosts";
import { isRemoteWindow } from "@/remote/remote-config";

/**
 * The Settings dock panel (a singleton, ⌘,): notifications, the Bash sandbox's extra folders,
 * Claude's device tools and the agent accounts. It holds the shared settings and accounts watches while it is mounted;
 * dockview unmounts it when hidden, so nothing stays subscribed behind another tab. Never shows
 * credential contents: an account is a name, a status and link states.
 */
export function SettingsPanel(_props: IDockviewPanelProps<DockPanelParams>) {
  const settings = useAppSettings();
  const accounts = useAccounts();
  // A host's window shows the host's shared settings only: accounts, sign-in, remote access and pairing are host-only.
  const remote = isRemoteWindow();
  const ready = settings !== null && (remote || accounts !== null);
  return (
    <div
      data-testid="settings-panel"
      data-state={ready ? "ready" : "loading"}
      className="h-full min-h-0 overflow-y-auto bg-bg"
    >
      <div className="mx-auto flex max-w-[760px] flex-col gap-6 px-6 py-6">
        <h2 className="text-lg font-medium text-text">Settings</h2>
        <AppearanceSection />
        {/* This Mac's microphone and recogniser: never in a host's window. */}
        {remote ? null : <DictationSection />}
        {settings === null ? (
          <div className="py-10 text-center text-[13px] text-text-muted">Loading…</div>
        ) : (
          <>
            <NotificationsSection notify={settings.notify} />
            <SandboxSection sandbox={settings.sandbox} issues={settings.sandboxPathIssues} />
            <DeviceSection device={settings.device} />
            {/* This Mac's sleep: a host's window does not keep the host awake from here. */}
            {remote ? null : <PowerSection power={settings.power} keepingAwake={settings.keepingAwake} />}
          </>
        )}
        {remote ? null : (
          <>
            <AccountsSection accounts={accounts} />
            <SignInSection />
            <RemoteAccessSection />
            <PairedHostsSection />
          </>
        )}
      </div>
    </div>
  );
}
