import { describe, expect, it } from "vite-plus/test";
import { GLYPHS } from "@/components/ui/icon";
import { SCHEDULED_KIND_ICON, scheduledTaskKind } from "./scheduled-task-kind";

const task = (title: string, prompt = "", action?: "follow-ups" | "main-e2e" | "board-report") => ({
  title,
  prompt,
  ...(action === undefined ? {} : { action }),
});

describe("scheduledTaskKind", () => {
  it("reads the design's sample rows as the design draws them", () => {
    const icon = (t: ReturnType<typeof task>) => SCHEDULED_KIND_ICON[scheduledTaskKind(t)];
    expect(icon(task("Nightly e2e on main"))).toBe("test");
    expect(icon(task("Nightly dependency check"))).toBe("trusted");
    expect(icon(task("Weekly usage report"))).toBe("usage");
    expect(icon(task("Webhook retry audit"))).toBe("audit");
    expect(icon(task("Daily report"))).toBe("fileText");
  });

  it("maps every kind to the design's Phosphor glyph", () => {
    expect(GLYPHS[SCHEDULED_KIND_ICON.test].displayName).toBe("FlaskIcon");
    expect(GLYPHS[SCHEDULED_KIND_ICON.dependencies].displayName).toBe("ShieldCheckIcon");
    expect(GLYPHS[SCHEDULED_KIND_ICON.report].displayName).toBe("ChartBarIcon");
    expect(GLYPHS[SCHEDULED_KIND_ICON.audit].displayName).toBe("LinkIcon");
    expect(GLYPHS[SCHEDULED_KIND_ICON.generic].displayName).toBe("FileTextIcon");
  });

  it("takes a harness action's kind before its words", () => {
    expect(scheduledTaskKind(task("Anything", "", "main-e2e"))).toBe("test");
    expect(scheduledTaskKind(task("Daily board report", "", "board-report"))).toBe("report");
    expect(scheduledTaskKind(task("Collect follow-ups", "test findings", "follow-ups"))).toBe("generic");
  });

  it("reads the title before the prompt, and the prompt when the title says nothing", () => {
    expect(scheduledTaskKind(task("Webhook retry audit", "run the tests first"))).toBe("audit");
    expect(scheduledTaskKind(task("Nightly", "Run the whole e2e suite"))).toBe("test");
    expect(scheduledTaskKind(task("Monday", "Check for outdated packages"))).toBe("dependencies");
    expect(scheduledTaskKind(task("Morning", "Summarise token spend"))).toBe("report");
  });

  it("puts a dependency audit with dependency checks", () => {
    expect(scheduledTaskKind(task("Weekly dependency audit"))).toBe("dependencies");
    expect(scheduledTaskKind(task("pnpm audit"))).toBe("dependencies");
  });

  it("falls back to the generic tile", () => {
    expect(scheduledTaskKind(task("Summarise yesterday's commits", "Write a short note on {{date}}"))).toBe("generic");
    expect(scheduledTaskKind(task("", ""))).toBe("generic");
    // Words inside other words do not count ("latest" is not "test").
    expect(scheduledTaskKind(task("Latest contest results"))).toBe("generic");
  });
});
