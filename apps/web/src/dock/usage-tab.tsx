import type { DockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { ChartColumnIcon } from "lucide-react";
import { DockTab } from "./dock-tab";

const TITLE = "Usage";
const ATTRS = { "data-kind": "usage" } as const;
const ICON = <ChartColumnIcon aria-hidden className="size-3.5 shrink-0 text-text-muted" />;

/** The Usage panel's dock tab. */
export function UsageTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title={TITLE} attrs={ATTRS} leading={ICON} />;
}
