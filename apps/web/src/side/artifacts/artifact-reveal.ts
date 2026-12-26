import { artifactOfToolResult } from "@aftermath/contracts";
import { getSideLayout, toggleRight } from "../side-layout-store";
import type { RevealTarget } from "../side-reveal";
import { activateTab, appendBackgroundTab, setTabArtifact, sideTabsOf } from "../side-tabs-store";

/** The chat's tab of artifact `id`: the one it has, else a new one in the background. One per artifact. */
export const tabOfArtifact = (chatKey: string, id: string): string =>
  sideTabsOf(chatKey).find((t) => t.kind === "artifacts" && t.artifactId === id)?.id ?? appendBackgroundTab(chatKey, "artifacts");

/**
 * The Artifacts tab for what an `artifact_publish` made; none when it was published quietly
 * (`show: false`). `panel-effects.ts` refreshes what shows the artifact either way.
 */
export const artifactRevealTarget: RevealTarget = (chatKey, c) => {
  const ref = artifactOfToolResult(c.output);
  if (ref === null) return null;
  if (!c.show) return null;
  const tabId = tabOfArtifact(chatKey, ref.id);
  setTabArtifact(chatKey, tabId, ref.id);
  return tabId;
};

/** The owner opens an artifact, from the chat or the gallery: its tab, with the column open. `version` absent: the newest. */
export const openArtifact = (chatKey: string, id: string, version?: number): void => {
  const tabId = tabOfArtifact(chatKey, id);
  setTabArtifact(chatKey, tabId, id, version);
  activateTab(chatKey, tabId);
  if (!getSideLayout().rightOpen) toggleRight();
};
