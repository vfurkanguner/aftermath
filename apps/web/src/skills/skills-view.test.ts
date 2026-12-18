import { describe, expect, it } from "vite-plus/test";
import type { PluginItem, SkillItem } from "@aftermath/contracts";
import { pluginLogoFor } from "@/components/brand-logo-map";
import { filterPlugins, filterSkills, pluginTitle, skillSourceLabel, skillUsesLabel } from "./skills-view";

const skill = (name: string, scope: SkillItem["scope"], source: string, description = ""): SkillItem => ({
  name,
  description,
  scope,
  source,
  path: `/x/${name}/SKILL.md`,
  enabled: true,
});

const SKILLS = [
  skill("code-review", "project", "aftermath", "Review the diff"),
  skill("release-notes", "personal", "Personal", "Write release notes"),
  skill("design:tokens", "plugin", "design", "Keep UI on the tokens"),
];

describe("filterSkills", () => {
  it("All keeps every scope, Project and Personal keep theirs", () => {
    expect(filterSkills(SKILLS, "all", "").map((s) => s.name)).toEqual(["code-review", "release-notes", "design:tokens"]);
    expect(filterSkills(SKILLS, "project", "").map((s) => s.name)).toEqual(["code-review"]);
    expect(filterSkills(SKILLS, "personal", "").map((s) => s.name)).toEqual(["release-notes"]);
  });

  it("searches name, description and source, ignoring case", () => {
    expect(filterSkills(SKILLS, "all", "RELEASE").map((s) => s.name)).toEqual(["release-notes"]);
    expect(filterSkills(SKILLS, "all", "tokens").map((s) => s.name)).toEqual(["design:tokens"]);
    expect(filterSkills(SKILLS, "all", "aftermath").map((s) => s.name)).toEqual(["code-review"]);
    expect(filterSkills(SKILLS, "project", "release")).toEqual([]);
  });
});

describe("skillSourceLabel", () => {
  it("names a plugin's skill by its plugin", () => {
    expect(skillSourceLabel({ scope: "plugin", source: "Design kit" })).toBe("From Design kit");
    expect(skillSourceLabel({ scope: "project", source: "aftermath" })).toBe("aftermath");
    expect(skillSourceLabel({ scope: "personal", source: "Personal" })).toBe("Personal");
  });
});

describe("plugins", () => {
  const plugin = (name: string, category = ""): PluginItem => ({
    key: `${name}@m`,
    name,
    marketplace: "m",
    description: `${name} plugin`,
    author: "someone",
    category,
    installed: false,
    enabled: false,
  });

  it("filters by name, description and category", () => {
    const all = [plugin("linear", "productivity"), plugin("sentry", "monitoring")];
    expect(filterPlugins(all, "monit").map((p) => p.name)).toEqual(["sentry"]);
    expect(filterPlugins(all, "").length).toBe(2);
  });

  it("gives GitHub, Figma and Linear their marks", () => {
    expect(pluginLogoFor("GitHub")).toBe("github");
    expect(pluginLogoFor("figma")).toBe("figma");
    expect(pluginLogoFor("linear")).toBe("linear");
    expect(pluginLogoFor("sentry-mcp")).toBe("sentry");
    expect(pluginLogoFor("frontend-design")).toBeNull();
  });

  it("titles a plugin's name", () => {
    expect(pluginTitle("frontend-design")).toBe("Frontend design");
    expect(pluginTitle("github")).toBe("GitHub");
  });
});

describe("skillUsesLabel", () => {
  it("counts uses, says when there are none, and shows nothing without a count", () => {
    expect(skillUsesLabel(34)).toBe("34 uses");
    expect(skillUsesLabel(1)).toBe("1 use");
    expect(skillUsesLabel(0)).toBe("Not used yet");
    expect(skillUsesLabel(undefined)).toBeNull();
  });
});
