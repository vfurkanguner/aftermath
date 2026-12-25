import { ARTIFACT_PUBLISH_TOOL, artifactMarker, type ThreadEvent } from "@aftermath/contracts";
import { beforeEach, expect, test, vi } from "vite-plus/test";

vi.mock("../side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
let rightOpen = false;
const toggleRight = vi.fn(() => {
  rightOpen = !rightOpen;
});
vi.mock("../side-layout-store", () => ({ getSideLayout: () => ({ rightOpen }), toggleRight }));
let activeChat: string | null = null;
vi.mock("@/dock/dock-store", () => ({ getActiveChat: () => (activeChat === null ? null : { key: activeChat }) }));
vi.mock("@/diagnostics-gate", () => ({ DIAGNOSTICS_ENABLED: false }));
vi.mock("@/data/store", () => ({ getThreadMeta: () => undefined }));
type Fold = (threadId: string, events: ThreadEvent[], view: unknown, heldSince: number) => void;
let fold: Fold = () => undefined;
vi.mock("@/data/use-thread", () => ({ onThreadFold: (l: Fold) => ((fold = l), () => undefined) }));
const artifactPublished = vi.fn(async () => undefined);
vi.mock("@/data/artifacts", () => ({ artifactPublished }));

const tabs = await import("../side-tabs-store");
const { installSideReveal, revealSideTool } = await import("../side-reveal");
const { artifactRevealTarget, openArtifact } = await import("./artifact-reveal");

const TARGETS = new Map([["artifacts" as const, artifactRevealTarget]]);
const published = (id: string, version: number) => `${artifactMarker({ id, version })} Published "x", version ${version}.`;
const publish = (chat: string, id: string, version: number, input: object = {}) => revealSideTool(chat, ARTIFACT_PUBLISH_TOOL, input, TARGETS, published(id, version));

beforeEach(() => {
  rightOpen = false;
  toggleRight.mockClear();
  artifactPublished.mockClear();
});

test("each artifact gets one tab: a new version goes to the tab it has, and that tab follows the newest", async () => {
  activeChat = "a1";
  expect(await publish("a1", "one", 1)).toBe("reveal");
  expect(rightOpen).toBe(true);
  expect(await publish("a1", "two", 1)).toBe("reveal");
  expect(tabs.sideTabsOf("a1").map((t) => t.artifactId)).toEqual(["one", "two"]);

  openArtifact("a1", "one", 1);
  expect(tabs.sideTabsOf("a1")[0]!.artifactVersion).toBe(1);
  expect(await publish("a1", "one", 2)).toBe("reveal");
  expect(tabs.sideTabsOf("a1")).toHaveLength(2);
  expect(tabs.activeTabId("a1")).toBe(tabs.sideTabsOf("a1")[0]!.id);
  expect(tabs.sideTabsOf("a1")[0]!.artifactVersion).toBeUndefined();
  expect(artifactPublished).toHaveBeenLastCalledWith("one");
});

test("show: false makes no tab, but what shows the artifact is read again", async () => {
  activeChat = "a2";
  expect(await publish("a2", "one", 1, { show: false })).toBe("none");
  expect(tabs.sideTabsOf("a2")).toEqual([]);
  expect(rightOpen).toBe(false);
  expect(artifactPublished).toHaveBeenCalledWith("one");
});

test("the card opens the artifact's tab and the column; an open column stays open", () => {
  openArtifact("a3", "one");
  expect(rightOpen).toBe(true);
  openArtifact("a3", "one");
  expect(toggleRight).toHaveBeenCalledTimes(1);
  expect(tabs.sideTabsOf("a3")).toHaveLength(1);
  // The list is the same tab, with no artifact.
  tabs.setTabArtifact("a3", tabs.sideTabsOf("a3")[0]!.id, null);
  expect(tabs.sideTabsOf("a3")[0]!.artifactId).toBeUndefined();
});

test("a live publish by an agent that names no tool (Muse) opens it too; a quoted one does not", async () => {
  activeChat = "a4";
  installSideReveal(TARGETS);
  const at = new Date().toISOString();
  const send = (toolCallId: string, name: string, output: string) =>
    fold(
      "a4",
      [{ at, turnId: "t", body: { type: "tool-result", toolCallId, output, isError: false } } as unknown as ThreadEvent],
      { turns: [{ turnId: "t", state: "running", parts: [{ kind: "tool", toolCallId, name, input: {} }] }] },
      0,
    );
  send("c1", "Tool", `They wrote ${published("quoted", 1)}`);
  send("c2", "mcp__aftermath-threads__thread_read", published("quoted", 1));
  send("c3", "Tool", published("muse", 1));
  await vi.waitFor(() => expect(tabs.sideTabsOf("a4").map((t) => t.artifactId)).toEqual(["muse"]));
});
