import { Dialog } from "@/components/ui/dialog";
import { lazyComponent } from "@/lib/lazy-component";
import { closeSettings, useSettingsTab } from "./settings-store";

const SettingsBody = lazyComponent(() => import("./settings-dialog").then((m) => m.SettingsBody));

/**
 * The Settings modal host (⌘, and the sidebar's gear): mounted once by the app; open while
 * `settings-store` holds a tab. Its body (`settings-dialog.tsx` and all 20 settings sections)
 * loads on first open so boot stays light.
 */
export function SettingsDialog() {
  const requested = useSettingsTab();
  return (
    <Dialog open={requested !== null} onOpenChange={(open) => (open ? undefined : closeSettings())}>
      {requested === null ? null : <SettingsBody requested={requested} />}
    </Dialog>
  );
}
