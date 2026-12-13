import type { PluginItem, SkillItem } from "@aftermath/contracts";

/*
 * The pure side of the Skills and Plugins panels (UI v2): which rows a filter and a search keep,
 * what a skill's chip says, and which plugins have a real mark.
 */

export const SKILL_FILTERS = [
  { value: "all", label: "All" },
  { value: "project", label: "Project" },
  { value: "personal", label: "Personal" },
] as const;
export type SkillFilter = (typeof SKILL_FILTERS)[number]["value"];

const matches = (query: string, ...fields: ReadonlyArray<string>): boolean => {
  const q = query.trim().toLowerCase();
  return q === "" || fields.some((f) => f.toLowerCase().includes(q));
};

/** The skills a filter and a search keep: All holds plugins' skills too; the search reads name, description and source. */
export const filterSkills = (skills: ReadonlyArray<SkillItem>, filter: SkillFilter, query: string): SkillItem[] =>
  skills.filter((s) => (filter === "all" || s.scope === filter) && matches(query, s.name, s.description, s.source));

/** The chip beside a skill's name: its project, "Personal", or "From <plugin>". */
export const skillSourceLabel = (skill: Pick<SkillItem, "scope" | "source">): string =>
  skill.scope === "plugin" ? `From ${skill.source}` : skill.source;

/** The plugins a search keeps (name, description, author, marketplace, category). */
export const filterPlugins = (plugins: ReadonlyArray<PluginItem>, query: string): PluginItem[] =>
  plugins.filter((p) => matches(query, p.name, p.description, p.author, p.marketplace, p.category));

/** The real mark of a plugin that has one (by its name); null draws the plugin glyph. */
export type PluginMark = "github" | "figma" | "linear";
export const pluginMark = (name: string): PluginMark | null => {
  const n = name.toLowerCase();
  if (n === "github" || n.startsWith("github-")) return "github";
  if (n === "figma" || n.startsWith("figma-")) return "figma";
  if (n === "linear" || n.startsWith("linear-")) return "linear";
  return null;
};

/** The few not-installed plugins the Installed view suggests under its own list. */
export const DISCOVER_PREVIEW = 4;

const BRAND_TITLES: Readonly<Record<string, string>> = { github: "GitHub", gitlab: "GitLab", figma: "Figma", linear: "Linear" };

/** A plugin's name as a title ("frontend-design" → "Frontend design", "github" → "GitHub"). */
export const pluginTitle = (name: string): string => {
  const brand = BRAND_TITLES[name.toLowerCase()];
  if (brand !== undefined) return brand;
  const words = name.replace(/[-_]+/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
};
