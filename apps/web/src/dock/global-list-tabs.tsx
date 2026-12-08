import type { DockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { CalendarClockIcon, SquareTerminalIcon } from "lucide-react";
import { Icon } from "@/components/ui/icon";
import { DockTab } from "./dock-tab";

/* UI 1: the dock tabs of the sidebar's Scheduled and From terminal panels (beside Usage's). */

const SCHEDULED_ATTRS = { "data-kind": "scheduled" } as const;
const SCHEDULED_ICON = <Icon icon={CalendarClockIcon} size="sm" className="text-text-muted" />;
export function ScheduledTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Scheduled" attrs={SCHEDULED_ATTRS} leading={SCHEDULED_ICON} />;
}

const FROM_TERMINAL_ATTRS = { "data-kind": "from-terminal" } as const;
const FROM_TERMINAL_ICON = <Icon icon={SquareTerminalIcon} size="sm" className="text-text-muted" />;
export function FromTerminalTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="From terminal" attrs={FROM_TERMINAL_ATTRS} leading={FROM_TERMINAL_ICON} />;
}
