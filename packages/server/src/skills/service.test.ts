import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createSkill, ICON_BUDGET, listPlugins, MAX_ICON_BYTES, listSkills, parseSkillFrontmatter, readPluginIcon, SettingsFileError, SkillExistsError, setPluginEnabled, setSkillEnabled } from "./service.js";

let root: string;
let config: string;
let project: string;

const put = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};
const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const settings = async () => JSON.parse(await readFile(join(config, "settings.json"), "utf8")) as Record<string, unknown>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "aftermath-skills-"));
  config = join(root, ".claude");
  project = join(root, "repo");
  await put(join(project, ".claude", "skills", "code-review", "SKILL.md"), skillMd("code-review", "Review the diff for bugs"));
  await put(join(config, "skills", "release-notes", "SKILL.md"), skillMd("release-notes", '"Write release notes"'));
  // A folder without a SKILL.md is no skill.
  await mkdir(join(config, "skills", "empty"), { recursive: true });
  const kit = join(config, "plugins", "cache", "team", "design-kit", "1.0.0");
  await put(join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "design-kit", description: "Theme tokens", author: { name: "Your team" } }));
  await put(join(kit, "skills", "design-tokens", "SKILL.md"), skillMd("design-tokens", "Keep UI changes on the theme tokens"));
  await put(join(kit, "commands", "tokens.md"), "# tokens");
  await put(join(kit, ".mcp.json"), "{}");
  const sentry = join(config, "plugins", "cache", "sentry", "sentry", "abc");
  await put(join(sentry, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sentry", description: "Errors" }));
  await put(
    join(config, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "design-kit@team": [{ scope: "user", installPath: kit }],
        "sentry@sentry": [{ scope: "user", installPath: sentry }],
      },
    }),
  );
  const market = join(config, "plugins", "marketplaces", "team");
  await put(
    join(market, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "team",
      owner: { name: "Team" },
      plugins: [
        { name: "design-kit", description: "installed already" },
        { name: "linear", description: "Issues", category: "productivity" },
      ],
    }),
  );
  await put(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({ team: { installLocation: market } }));
  await put(
    join(config, "settings.json"),
    JSON.stringify({ model: "opus", enabledPlugins: { "design-kit@team": true, "sentry@sentry": false }, permissions: { allow: ["Bash(ls)"] } }),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("parseSkillFrontmatter", () => {
  it("reads plain, quoted and folded values", () => {
    expect(parseSkillFrontmatter('---\nname: a\ndescription: "say \\"hi\\""\n---\n')).toEqual({ name: "a", description: 'say "hi"' });
    expect(parseSkillFrontmatter("---\nname: b\ndescription: >\n  one\n  two\n---\nbody")).toEqual({ name: "b", description: "one two" });
    expect(parseSkillFrontmatter("no frontmatter")).toEqual({ name: "", description: "" });
  });
});

describe("listSkills", () => {
  it("lists project, personal and enabled plugins' skills", async () => {
    const skills = await listSkills({ configDir: config, projects: [{ id: "p1", name: "aftermath", path: project }] });
    expect(skills.map((s) => [s.name, s.scope, s.source, s.enabled])).toEqual([
      ["code-review", "project", "aftermath", true],
      ["release-notes", "personal", "Personal", true],
      ["design-kit:design-tokens", "plugin", "design-kit", true],
    ]);
    expect(skills[0]?.projectId).toBe("p1");
    expect(skills[1]?.description).toBe("Write release notes");
  });

  it("switches a skill off and on with a deny rule, keeping the rest of settings.json", async () => {
    await setSkillEnabled(config, "code-review", false);
    let s = await settings();
    expect(s["model"]).toBe("opus");
    expect(s["permissions"]).toEqual({ allow: ["Bash(ls)"], deny: ["Skill(code-review)"] });
    const skills = await listSkills({ configDir: config, projects: [{ id: "p1", name: "aftermath", path: project }] });
    expect(skills.find((x) => x.name === "code-review")?.enabled).toBe(false);
    await setSkillEnabled(config, "code-review", true);
    s = await settings();
    expect(s["permissions"]).toEqual({ allow: ["Bash(ls)"], deny: [] });
  });

  it("writes through a linked settings.json and keeps the link", async () => {
    const real = join(root, "shared-settings.json");
    await writeFile(real, JSON.stringify({ keep: 1 }));
    await rm(join(config, "settings.json"));
    await symlink(real, join(config, "settings.json"));
    await setSkillEnabled(config, "x", false);
    expect((await lstat(join(config, "settings.json"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(config, "settings.json"))).toBe(real);
    expect(JSON.parse(await readFile(real, "utf8"))).toEqual({ keep: 1, permissions: { deny: ["Skill(x)"] } });
  });

  it("keeps both of two overlapping switches", async () => {
    await Promise.all([setSkillEnabled(config, "a", false), setSkillEnabled(config, "b", false), setPluginEnabled(config, "sentry@sentry", true)]);
    const s = await settings();
    expect(s["permissions"]).toEqual({ allow: ["Bash(ls)"], deny: ["Skill(a)", "Skill(b)"] });
    expect(s["enabledPlugins"]).toEqual({ "design-kit@team": true, "sentry@sentry": true });
  });

  it("names a skill by its folder when its frontmatter name could not be switched", async () => {
    await put(join(config, "skills", "release-check", "SKILL.md"), skillMd("Release Check", "Check a release"));
    const skills = await listSkills({ configDir: config, projects: [] });
    expect(skills.map((s) => s.name)).toContain("release-check");
    expect(skills.map((s) => s.name)).not.toContain("Release Check");
  });

  it("refuses a permissions.deny or enabledPlugins of another shape instead of replacing it", async () => {
    const odd = JSON.stringify({ permissions: { deny: "Bash(rm)" }, enabledPlugins: ["x"] });
    await writeFile(join(config, "settings.json"), odd);
    await expect(setSkillEnabled(config, "x", false)).rejects.toBeInstanceOf(SettingsFileError);
    await expect(setPluginEnabled(config, "sentry@sentry", true)).rejects.toBeInstanceOf(SettingsFileError);
    expect(await readFile(join(config, "settings.json"), "utf8")).toBe(odd);
  });

  it("refuses a settings.json that is not a JSON object", async () => {
    await writeFile(join(config, "settings.json"), "[1,");
    await expect(setSkillEnabled(config, "x", false)).rejects.toBeInstanceOf(SettingsFileError);
    expect(await readFile(join(config, "settings.json"), "utf8")).toBe("[1,");
  });
});

describe("createSkill", () => {
  it("writes a SKILL.md the list then shows, and refuses a second of that name", async () => {
    const path = await createSkill(join(config, "skills"), "migration-check", 'Check "migrations"');
    expect(path).toBe(join(config, "skills", "migration-check", "SKILL.md"));
    const skills = await listSkills({ configDir: config, projects: [] });
    expect(skills.find((s) => s.name === "migration-check")?.description).toBe('Check "migrations"');
    await expect(createSkill(join(config, "skills"), "migration-check", "again")).rejects.toBeInstanceOf(SkillExistsError);
  });
});

describe("listPlugins", () => {
  it("lists installed plugins with their parts, and the marketplace's others to discover", async () => {
    const { installed, discover } = await listPlugins(config);
    expect(installed.map((p) => [p.key, p.enabled, p.author])).toEqual([
      ["design-kit@team", true, "Your team"],
      ["sentry@sentry", false, "sentry"],
    ]);
    expect(installed[0]?.parts).toEqual({ mcp: true, commands: 1, skills: ["design-tokens"], agents: 0, hooks: false });
    expect(discover.map((p) => [p.key, p.category, p.author, p.installed])).toEqual([["linear@team", "productivity", "Team", false]]);
  });

  it("switches a plugin in enabledPlugins", async () => {
    await setPluginEnabled(config, "sentry@sentry", true);
    expect((await settings())["enabledPlugins"]).toEqual({ "design-kit@team": true, "sentry@sentry": true });
    const skills = await listSkills({ configDir: config, projects: [] });
    expect(skills.map((s) => s.name)).toContain("design-kit:design-tokens");
  });

  it("reads a plugin's own icon from plugin.json, else from its marketplace entry, as a data URL", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const kit = join(config, "plugins", "cache", "team", "design-kit", "1.0.0");
    await mkdir(join(kit, "assets"), { recursive: true });
    await writeFile(join(kit, "assets", "icon.png"), png);
    await put(join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "design-kit", icon: "./assets/icon.png" }));
    const market = join(config, "plugins", "marketplaces", "team");
    await put(join(market, "plugins", "linear", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await put(
      join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "team",
        plugins: [
          { name: "design-kit", icon: "data:image/png;base64,AAAA" },
          { name: "linear", source: "./plugins/linear", icon: "logo.svg" },
          { name: "remote", icon: "https://example.com/icon.png" },
        ],
      }),
    );
    // sentry has no manifest icon but its marketplace entry gives one.
    await put(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({ team: { installLocation: market }, sentry: { installLocation: join(root, "sentry-market") } }));
    await put(join(root, "sentry-market", ".claude-plugin", "marketplace.json"), JSON.stringify({ plugins: [{ name: "sentry", icon: "data:image/svg+xml;base64,PHN2Zy8+" }] }));
    const { installed, discover } = await listPlugins(config);
    // The manifest's icon wins over the marketplace entry's.
    expect(installed.find((p) => p.key === "design-kit@team")?.icon).toBe(`data:image/png;base64,${png.toString("base64")}`);
    expect(installed.find((p) => p.key === "sentry@sentry")?.icon).toBe("data:image/svg+xml;base64,PHN2Zy8+");
    expect(discover.find((p) => p.key === "linear@team")?.icon).toBe(
      `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64")}`,
    );
    // A remote URL is never fetched: no icon.
    const remote = discover.find((p) => p.key === "remote@team");
    expect(remote).toBeDefined();
    expect(remote && "icon" in remote).toBe(false);
  });

  it("reads no icon from outside the plugin's folder, of an unknown type, too big, or remote", async () => {
    const plugin = join(root, "plug");
    await put(join(plugin, "icon.png"), "png");
    await put(join(plugin, "notes.txt"), "text");
    await put(join(root, "secret.png"), "secret");
    await put(join(plugin, "big.png"), "x".repeat(MAX_ICON_BYTES + 1));
    await symlink(join(root, "secret.png"), join(plugin, "link.png"));
    expect(await readPluginIcon("icon.png", plugin, plugin)).toBe(`data:image/png;base64,${Buffer.from("png").toString("base64")}`);
    expect(await readPluginIcon("../secret.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon(join(root, "secret.png"), plugin, plugin)).toBeNull();
    expect(await readPluginIcon("link.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("notes.txt", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("big.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("missing.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("https://example.com/icon.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("//example.com/icon.png", plugin, plugin)).toBeNull();
    expect(await readPluginIcon(`file://${join(plugin, "icon.png")}`, plugin, plugin)).toBeNull();
    expect(await readPluginIcon("data:text/html,<script>", plugin, plugin)).toBeNull();
    expect(await readPluginIcon("data:image/gif;base64,R0lGOD", plugin, plugin)).toBe("data:image/gif;base64,R0lGOD");
    expect(await readPluginIcon(42, plugin, plugin)).toBeNull();
  });

  it("keeps one reply's icons within a total budget, installed plugins first", async () => {
    // A marketplace of many entries, each with an icon just under the per-icon cap.
    const market = join(config, "plugins", "marketplaces", "team");
    const count = Math.ceil(ICON_BUDGET / MAX_ICON_BYTES) * 2;
    const plugins = [];
    for (let i = 0; i < count; i++) {
      await put(join(market, "icons", `p${i}.svg`), `<svg>${"x".repeat(MAX_ICON_BYTES - 20)}</svg>`);
      plugins.push({ name: `p${String(i).padStart(3, "0")}`, icon: `icons/p${i}.svg` });
    }
    await put(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "team", plugins }));
    const kit = join(config, "plugins", "cache", "team", "design-kit", "1.0.0");
    await put(join(kit, "icon.svg"), "<svg/>");
    await put(join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "design-kit", icon: "icon.svg" }));
    const { installed, discover } = await listPlugins(config);
    expect(installed.find((p) => p.key === "design-kit@team")?.icon).toBeDefined();
    const icons = [...installed, ...discover].flatMap((p) => (p.icon === undefined ? [] : [p.icon]));
    expect(icons.reduce((n, u) => n + u.length, 0)).toBeLessThanOrEqual(ICON_BUDGET);
    // Some got theirs, the rest show the initial.
    expect(discover.filter((p) => p.icon !== undefined).length).toBeGreaterThan(0);
    expect(discover.filter((p) => p.icon === undefined).length).toBeGreaterThan(0);
  });

  it("reads nothing from a missing config", async () => {
    expect(await listPlugins(join(root, "nope"))).toEqual({ installed: [], discover: [] });
    expect(await listSkills({ configDir: join(root, "nope"), projects: [] })).toEqual([]);
  });
});
