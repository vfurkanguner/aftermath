import type { BoardWorkflowStatus } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { shouldShowWorkflowChip, WorkflowChipView } from "./workflow-chip";

const emptyStatus: BoardWorkflowStatus = {
  projectId: "p1",
  hasWorkflowFile: false,
  configError: null,
  ecosystems: [],
  checksCount: 0,
  activeSlots: 0,
  idleSlots: 0,
  activeStacks: 0,
  recentWakeNotices: [],
};

const activeStatus: BoardWorkflowStatus = {
  projectId: "p1",
  hasWorkflowFile: true,
  configError: null,
  ecosystems: ["js", "rust"],
  checksCount: 4,
  activeSlots: 1,
  idleSlots: 2,
  activeStacks: 3,
  recentWakeNotices: [
    {
      kind: "card-merge-held",
      projectId: "p1",
      cardId: "c1",
      goalId: null,
      title: "Card 1",
      summary: "Check unit failed on c1",
      at: "2026-12-26T00:00:00.000Z",
    },
  ],
};

const errorStatus: BoardWorkflowStatus = {
  ...emptyStatus,
  hasWorkflowFile: true,
  configError: "aftermath.workflow.json: invalid JSON",
};

describe("WorkflowChipView", () => {
  it("hides itself completely when a project has no workflow state", () => {
    expect(shouldShowWorkflowChip(emptyStatus)).toBe(false);
    expect(renderToStaticMarkup(<WorkflowChipView status={emptyStatus} />)).toBe("");
  });

  it("renders a compact workflow trigger with active stacks badge when workflow is active", () => {
    expect(shouldShowWorkflowChip(activeStatus)).toBe(true);
    const html = renderToStaticMarkup(<WorkflowChipView status={activeStatus} />);
    expect(html).toContain('data-testid="board-workflow-chip"');
    expect(html).toContain("Workflow");
    expect(html).toContain('data-testid="board-workflow-stacks"');
    expect(html).toContain("· 3");
    expect(html).not.toContain('data-config-error="true"');
  });

  it("surfaces fail-closed config errors directly on the toolbar chip", () => {
    expect(shouldShowWorkflowChip(errorStatus)).toBe(true);
    const html = renderToStaticMarkup(<WorkflowChipView status={errorStatus} />);
    expect(html).toContain('data-testid="board-workflow-chip"');
    expect(html).toContain('data-config-error="true"');
    expect(html).toContain("Workflow error");
  });
});
