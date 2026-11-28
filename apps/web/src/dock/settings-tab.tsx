import type { DockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { SettingsIcon } from "lucide-react";
import { DockTab } from "./dock-tab";

const TITLE = "Settings";
const ATTRS = { "data-kind": "settings" } as const;
const ICON = <SettingsIcon aria-hidden className="size-3.5 shrink-0 text-text-muted" />;

/** The Settings panel's dock tab. */
export function SettingsTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title={TITLE} attrs={ATTRS} leading={ICON} />;
}
