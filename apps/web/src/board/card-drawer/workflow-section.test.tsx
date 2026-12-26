import type { CardWorkflowView } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { CardWorkflowDetails, formatDurationMs, hasWorkflowContent } from "./workflow-view";

const emptyView: CardWorkflowView = {
  cardId: "c1",
  stackedOn: null,
  attestations: [],
  timing: [],
  reproCommands: [],
};

const fullView: CardWorkflowView = {
  cardId: "c2",
  stackedOn: {
    parentCardId: "parent-1",
    parentSyncedSha: "abcdef1234567890abcdef1234567890abcdef12",
    stackRootId: "parent-1",
  },
  attestations: [
    { checkId: "unit", status: "passed", durationMs: 420, createdAt: "2026-12-26T00:00:00.000Z" },
    { checkId: "lint", status: "passed", durationMs: 1200, createdAt: "2026-12-26T00:00:01.000Z" },
    { checkId: "typecheck", status: "failed", durationMs: 65_000, createdAt: "2026-12-26T00:00:02.000Z" },
  ],
  timing: [
    {
      stepName: "unit",
      wallMs: 2400,
      medianWallMs: 1000,
      wallDeltaPct: 140,
      cpuTotalMs: 2200,
      medianCpuTotalMs: 900,
      cpuDeltaPct: 144,
      sampleCount: 5,
      diagnosis: "code-regression",
    },
    {
      stepName: "build",
      wallMs: 8000,
      medianWallMs: 4000,
      wallDeltaPct: 100,
      cpuTotalMs: 3900,
      medianCpuTotalMs: 3800,
      cpuDeltaPct: 3,
      sampleCount: 5,
      diagnosis: "host-throttled",
    },
  ],
  reproCommands: [
    { label: "Unit tests", tier: "fast", command: "cd '/tmp/wt' && vp test run" },
  ],
};

describe("CardWorkflowDetails", () => {
  it("renders nothing when a card has no workflow metadata", () => {
    expect(hasWorkflowContent(emptyView)).toBe(false);
    expect(renderToStaticMarkup(<CardWorkflowDetails view={emptyView} />)).toBe("");
  });

  it("renders stacked parent, attestations, CI timing verdicts, and local repro commands", () => {
    expect(hasWorkflowContent(fullView)).toBe(true);
    const html = renderToStaticMarkup(<CardWorkflowDetails view={fullView} parentTitle="Parent Card Title" />);
    expect(html).toContain('data-testid="drawer-meta-stack"');
    expect(html).toContain("Parent Card Title");
    expect(html).toContain("abcdef1");
    expect(html).toContain('data-testid="drawer-attestations-passed"');
    expect(html).toContain("2 passed");
    expect(html).toContain('data-testid="drawer-attestations-failed"');
    expect(html).toContain("1 failed");
    expect(html).toContain('data-verdict="code-regression"');
    expect(html).toContain("+140% slower");
    expect(html).toContain('data-verdict="host-throttled"');
    expect(html).toContain("+100% host load");
    expect(html).toContain('data-testid="drawer-workflow-repro-copy"');
    expect(html).toContain("Unit tests");
  });

  it("formats durations cleanly across ms, seconds, and minutes", () => {
    expect(formatDurationMs(420)).toBe("420ms");
    expect(formatDurationMs(2400)).toBe("2.4s");
    expect(formatDurationMs(12_000)).toBe("12s");
    expect(formatDurationMs(65_000)).toBe("1m 5s");
    expect(formatDurationMs(120_000)).toBe("2m");
  });
});
