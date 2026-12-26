import type { DockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { DockTab } from "./dock-tab";

/* UI 1: the dock tabs of the sidebar's Scheduled and From terminal panels (beside Usage's). */

const SCHEDULED_ATTRS = { "data-kind": "scheduled" } as const;
export function ScheduledTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Automations" attrs={SCHEDULED_ATTRS} icon="scheduled" showIcon />;
}

const FROM_TERMINAL_ATTRS = { "data-kind": "from-terminal" } as const;
export function FromTerminalTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="From terminal" attrs={FROM_TERMINAL_ATTRS} icon="fromTerminal" showIcon />;
}

const DOCS_ATTRS = { "data-kind": "docs" } as const;
export function DocsTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Docs" attrs={DOCS_ATTRS} icon="docs" showIcon />;
}

const SKILLS_ATTRS = { "data-kind": "skills" } as const;
export function SkillsTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Skills" attrs={SKILLS_ATTRS} icon="skills" showIcon />;
}

const PLUGINS_ATTRS = { "data-kind": "plugins" } as const;
export function PluginsTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Plugins" attrs={PLUGINS_ATTRS} icon="plugins" showIcon />;
}

const ARTIFACTS_ATTRS = { "data-kind": "artifacts" } as const;
export function ArtifactsGalleryTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Artifacts" attrs={ARTIFACTS_ATTRS} icon="artifact" showIcon />;
}

const PULL_REQUESTS_ATTRS = { "data-kind": "prs" } as const;
export function PullRequestsTab({ api }: IDockviewPanelHeaderProps<DockPanelParams>) {
  return <DockTab api={api} title="Git" attrs={PULL_REQUESTS_ATTRS} icon="branch" showIcon />;
}
