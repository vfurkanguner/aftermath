import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginItem, PluginParts, PluginsList, SkillItem } from "@aftermath/contracts";
import { newSkillFile, SKILL_NAME_RE, skillDenyRule } from "@aftermath/contracts";

/*
 * Skills and Plugins (UI v2): what the agent's CLI loads, read from disk on every list. The
 * owner's config is `<home>/.claude` (the default account; another account links its `skills`,
 * `plugins` and `settings.json` to it by default). The only writes are to its `settings.json`:
 * a skill's `Skill(<name>)` deny rule and a plugin's `enabledPlugins` entry, the file kept as it
 * was otherwise (a link stays a link: the file it points at is replaced).
 */

/** Files above this are not read (a SKILL.md, a manifest, settings.json). */
const MAX_FILE_BYTES = 1024 * 1024;
/** A marketplace's catalog may be bigger. */
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const DESCRIPTION_MAX = 300;
/** Skills read per folder, and plugins offered per marketplace. */
const PER_DIR_MAX = 500;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const clip = (s: string): string => (s.length > DESCRIPTION_MAX ? `${s.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : s);

const readText = async (file: string, max = MAX_FILE_BYTES): Promise<string | null> => {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > max) return null;
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
};

const readJson = async (file: string, max = MAX_FILE_BYTES): Promise<unknown> => {
  const text = await readText(file, max);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const subdirs = async (dir: string): Promise<string[]> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    // A linked skill folder counts (stat follows it); hidden folders do not.
    const out: string[] = [];
    for (const e of entries.slice(0, PER_DIR_MAX)) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) out.push(e.name);
      else if (e.isSymbolicLink() && (await stat(join(dir, e.name)).catch(() => null))?.isDirectory() === true) out.push(e.name);
    }
    return out.sort();
  } catch {
    return [];
  }
};

/**
 * A SKILL.md's frontmatter `name` and `description` (plain or quoted scalars, or a `>`/`|` block).
 * Pure: exported for tests.
 */
export const parseSkillFrontmatter = (text: string): { name: string; description: string } => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (m === null) return { name: "", description: "" };
  const lines = (m[1] ?? "").split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i] ?? "");
    if (kv === null) continue;
    const key = kv[1] ?? "";
    let value = (kv[2] ?? "").trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-" || value === "") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1] ?? "")) block.push((lines[++i] ?? "").trim());
      value = block.join(" ");
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
      if (kv[2]?.trim().startsWith('"') === true) value = value.replace(/\\"/g, '"');
    }
    fields[key] = value;
  }
  return { name: fields["name"] ?? "", description: fields["description"] ?? "" };
};

/** The skills in a `skills/` folder: one per subfolder holding a SKILL.md. */
const skillsIn = async (dir: string): Promise<Array<{ name: string; description: string; path: string }>> => {
  const out: Array<{ name: string; description: string; path: string }> = [];
  for (const sub of await subdirs(dir)) {
    const path = join(dir, sub, "SKILL.md");
    const text = await readText(path);
    if (text === null) continue;
    const fm = parseSkillFrontmatter(text);
    // A frontmatter name the CLI could not be told to deny (a space, say) falls back to the folder's.
    const named = fm.name.trim();
    out.push({ name: SKILL_NAME_RE.test(named) ? named : sub, description: clip(fm.description.trim()), path });
  }
  return out;
};

/** `settings.json` of the owner's config: `{}` when absent; null when it is not a JSON object. */
const readSettings = async (configDir: string, name = "settings.json"): Promise<Record<string, unknown> | null> => {
  const file = join(configDir, name);
  const exists = await lstat(file).then(
    () => true,
    () => false,
  );
  if (!exists) return {};
  const parsed = await readJson(file);
  return isRecord(parsed) ? parsed : null;
};

const denied = (settings: Record<string, unknown> | null): ReadonlySet<string> => {
  const perms = settings?.["permissions"];
  const deny = isRecord(perms) && Array.isArray(perms["deny"]) ? perms["deny"] : [];
  return new Set(deny.filter((r): r is string => typeof r === "string"));
};

const enabledPlugins = (settings: Record<string, unknown> | null): Readonly<Record<string, unknown>> => {
  const e = settings?.["enabledPlugins"];
  return isRecord(e) ? e : {};
};

interface InstalledPlugin {
  readonly key: string;
  readonly name: string;
  readonly marketplace: string;
  readonly installPath: string;
}

/** `plugins/installed_plugins.json` (v2: key → install records; v1: key → one record). */
const installedPlugins = async (configDir: string): Promise<InstalledPlugin[]> => {
  const file = await readJson(join(configDir, "plugins", "installed_plugins.json"));
  if (!isRecord(file)) return [];
  const plugins = isRecord(file["plugins"]) ? file["plugins"] : {};
  const out: InstalledPlugin[] = [];
  for (const [key, value] of Object.entries(plugins)) {
    const at = key.lastIndexOf("@");
    if (at <= 0) continue;
    const records = Array.isArray(value) ? value : [value];
    // The user-scope install, else the first: the CLI loads one copy per plugin.
    const record = records.find((r) => isRecord(r) && r["scope"] === "user") ?? records[0];
    if (!isRecord(record)) continue;
    const installPath = str(record["installPath"]);
    if (installPath === "") continue;
    out.push({ key, name: key.slice(0, at), marketplace: key.slice(at + 1), installPath });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

const countFiles = async (dir: string, ext: string): Promise<number> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    let n = 0;
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(ext)) n++;
      else if (e.isDirectory()) n += await countFiles(join(dir, e.name), ext);
    }
    return n;
  } catch {
    return 0;
  }
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const partsOf = async (root: string, manifest: Record<string, unknown>): Promise<PluginParts> => ({
  mcp: isRecord(manifest["mcpServers"]) || typeof manifest["mcpServers"] === "string" || (await exists(join(root, ".mcp.json"))),
  commands: await countFiles(join(root, "commands"), ".md"),
  skills: (await skillsIn(join(root, "skills"))).map((s) => s.name),
  agents: await countFiles(join(root, "agents"), ".md"),
  hooks: manifest["hooks"] !== undefined || (await exists(join(root, "hooks", "hooks.json"))),
});

const authorOf = (v: unknown): string => (isRecord(v) ? str(v["name"]) : str(v));

/**
 * An icon file above this is not read; a data URL above its base64 size is dropped. The tile is
 * 36 px, so a real icon is a few KB.
 */
export const MAX_ICON_BYTES = 64 * 1024;
const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;
const MAX_ICON_URL = base64Length(MAX_ICON_BYTES) + 64;
/**
 * All the icons of one `listPlugins` reply together (data URL characters): once it is used up the
 * rest are left out (their tiles show the initial), so one marketplace of 500 entries with big icons
 * cannot make the reply, or the files read for it, huge.
 */
export const ICON_BUDGET = 2 * 1024 * 1024;

/** What is left of an icon budget; `readPluginIcon` takes from it. */
export interface IconBudget {
  left: number;
}
const ICON_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};
const ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)(?:;[\w=.+-]+)*,/i;

const inside = (dir: string, path: string): boolean => {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/**
 * A plugin's declared `icon` as a `data:image/…` URL, or null. A data URL is kept as it is; any
 * other URL (http, file, `//host`) is never fetched; a path is read relative to `base`, and only
 * when the real file (links followed) is an image inside `within`. With a `budget`, an icon that
 * does not fit what is left of it is null (a file is then not read) and one that does is taken from
 * it. Exported for tests.
 */
export const readPluginIcon = async (value: unknown, base: string, within: string, budget?: IconBudget): Promise<string | null> => {
  const fits = (length: number): boolean => budget === undefined || length <= budget.left;
  const take = (url: string): string => {
    if (budget !== undefined) budget.left -= url.length;
    return url;
  };
  const v = str(value).trim();
  if (v === "") return null;
  if (ICON_DATA_URL_RE.test(v)) return v.length <= MAX_ICON_URL && fits(v.length) ? take(v) : null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith("//") || isAbsolute(v)) return null;
  const type = ICON_TYPES[extname(v).toLowerCase()];
  if (type === undefined) return null;
  try {
    const [root, file] = await Promise.all([realpath(within), realpath(resolve(base, v))]);
    if (!inside(root, file)) return null;
    const info = await stat(file);
    const prefix = `data:${type};base64,`;
    if (!info.isFile() || info.size > MAX_ICON_BYTES || !fits(prefix.length + base64Length(info.size))) return null;
    const url = `${prefix}${(await readFile(file)).toString("base64")}`;
    // The file may have grown since the stat.
    return url.length <= MAX_ICON_URL && fits(url.length) ? take(url) : null;
  } catch {
    return null;
  }
};

/** The folder a marketplace entry's plugin lives in: its local `source`, else the marketplace's. */
const entryRoot = (location: string, item: Record<string, unknown>): string => {
  const source = str(item["source"]);
  if (source === "" || /^[a-z][a-z0-9+.-]*:/i.test(source) || isAbsolute(source)) return location;
  return resolve(location, source);
};

interface Catalog {
  readonly location: string;
  readonly owner: string;
  readonly items: ReadonlyArray<Record<string, unknown>>;
}

/** Each known marketplace's catalog (`.claude-plugin/marketplace.json`), by marketplace name. */
const readCatalogs = async (configDir: string): Promise<Map<string, Catalog>> => {
  const out = new Map<string, Catalog>();
  const known = await readJson(join(configDir, "plugins", "known_marketplaces.json"));
  for (const [marketplace, entry] of Object.entries(isRecord(known) ? known : {})) {
    if (!isRecord(entry)) continue;
    const location = str(entry["installLocation"]) || join(configDir, "plugins", "marketplaces", marketplace);
    const catalog = await readJson(join(location, ".claude-plugin", "marketplace.json"), MAX_CATALOG_BYTES);
    if (!isRecord(catalog) || !Array.isArray(catalog["plugins"])) continue;
    const items = catalog["plugins"].slice(0, PER_DIR_MAX).filter(isRecord);
    out.set(marketplace, { location, owner: authorOf(catalog["owner"]), items });
  }
  return out;
};

/** A marketplace entry's icon, read inside the marketplace's folder. */
const entryIcon = (catalog: Catalog, item: Record<string, unknown>, budget: IconBudget): Promise<string | null> =>
  readPluginIcon(item["icon"], entryRoot(catalog.location, item), catalog.location, budget);

export interface SkillsSource {
  /** The owner's config dir, `<home>/.claude`. */
  readonly configDir: string;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string; readonly path: string }>;
}

/** Project skills (in the projects' order), then Personal, then each enabled plugin's. */
export const listSkills = async ({ configDir, projects }: SkillsSource): Promise<SkillItem[]> => {
  const settings = await readSettings(configDir);
  const deny = denied(settings);
  const out: SkillItem[] = [];
  const add = (s: { name: string; description: string; path: string }, scope: SkillItem["scope"], source: string, projectId?: string) =>
    out.push({
      name: s.name,
      description: s.description,
      scope,
      source,
      ...(projectId === undefined ? {} : { projectId }),
      path: s.path,
      enabled: !deny.has(skillDenyRule(s.name)),
    });
  for (const p of projects) for (const s of await skillsIn(join(p.path, ".claude", "skills"))) add(s, "project", p.name, p.id);
  for (const s of await skillsIn(join(configDir, "skills"))) add(s, "personal", "Personal");
  const on = enabledPlugins(settings);
  for (const plugin of await installedPlugins(configDir)) {
    if (on[plugin.key] !== true) continue;
    for (const s of await skillsIn(join(plugin.installPath, "skills"))) add({ ...s, name: `${plugin.name}:${s.name}` }, "plugin", plugin.name);
  }
  return out;
};

export const listPlugins = async (configDir: string): Promise<PluginsList> => {
  const settings = await readSettings(configDir);
  const on = enabledPlugins(settings);
  const catalogs = await readCatalogs(configDir);
  // Installed plugins take from it first.
  const budget: IconBudget = { left: ICON_BUDGET };
  const installed: PluginItem[] = [];
  for (const p of await installedPlugins(configDir)) {
    const manifest = await readJson(join(p.installPath, ".claude-plugin", "plugin.json"));
    const m = isRecord(manifest) ? manifest : {};
    // Its own manifest's icon, else its marketplace entry's.
    const catalog = catalogs.get(p.marketplace);
    const item = catalog?.items.find((i) => str(i["name"]) === p.name);
    const icon =
      (await readPluginIcon(m["icon"], p.installPath, p.installPath, budget)) ??
      (catalog !== undefined && item !== undefined ? await entryIcon(catalog, item, budget) : null);
    installed.push({
      key: p.key,
      name: str(m["name"]) || p.name,
      marketplace: p.marketplace,
      description: clip(str(m["description"])),
      author: authorOf(m["author"]) || p.marketplace,
      category: "",
      installed: true,
      enabled: on[p.key] === true,
      parts: await partsOf(p.installPath, m),
      ...(icon === null ? {} : { icon }),
    });
  }
  const have = new Set(installed.map((p) => p.key));
  const discover: PluginItem[] = [];
  for (const [marketplace, catalog] of catalogs) {
    const { owner } = catalog;
    for (const item of catalog.items) {
      const name = str(item["name"]);
      const key = `${name}@${marketplace}`;
      if (name === "" || have.has(key)) continue;
      const icon = await entryIcon(catalog, item, budget);
      discover.push({
        key,
        name,
        marketplace,
        description: clip(str(item["description"])),
        author: authorOf(item["author"]) || owner || marketplace,
        category: str(item["category"]),
        installed: false,
        enabled: false,
        ...(icon === null ? {} : { icon }),
      });
    }
  }
  return { installed, discover: discover.sort((a, b) => a.name.localeCompare(b.name)) };
};

export class SettingsFileError extends Error {}

const NOT_EDITABLE = "~/.claude/settings.json is not a JSON object Aftermath can edit. Fix it by hand first.";

/** The edits of `settings.json`, one after another: two quick switches must not both read the old file. */
let settingsQueue: Promise<unknown> = Promise.resolve();

/**
 * Applies `edit` to `settings.json` and writes it back: the real file behind a link is replaced
 * (temp file + rename beside it, its mode kept), so a linked `settings.json` stays linked. Edits
 * run one at a time, each reading what the one before it wrote.
 */
export const editSettings = (configDir: string, edit: (settings: Record<string, unknown>) => void): Promise<void> => {
  const run = settingsQueue.then(
    () => editSettingsNow(configDir, edit),
    () => editSettingsNow(configDir, edit),
  );
  settingsQueue = run.catch(() => undefined);
  return run;
};

const editSettingsNow = async (configDir: string, edit: (settings: Record<string, unknown>) => void): Promise<void> => {
  const link = join(configDir, "settings.json");
  const settings = await readSettings(configDir);
  if (settings === null) throw new SettingsFileError(NOT_EDITABLE);
  edit(settings);
  const file = await realpath(link).catch(() => link);
  const mode = await stat(file).then(
    (st) => st.mode & 0o777,
    () => 0o644,
  );
  const tmp = join(dirname(file), `.${basename(file)}.aftermath-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode });
    await chmod(tmp, mode);
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true });
    throw new SettingsFileError("Could not write ~/.claude/settings.json.");
  }
};

/** Adds or drops the skill's `Skill(<name>)` deny rule. */
export const setSkillEnabled = (configDir: string, name: string, enabled: boolean): Promise<void> =>
  editSettings(configDir, (settings) => {
    const rule = skillDenyRule(name);
    // A `permissions` or `deny` of another shape is the owner's: refused, never replaced.
    if (settings["permissions"] !== undefined && !isRecord(settings["permissions"])) throw new SettingsFileError(NOT_EDITABLE);
    const perms = isRecord(settings["permissions"]) ? settings["permissions"] : {};
    if (perms["deny"] !== undefined && !Array.isArray(perms["deny"])) throw new SettingsFileError(NOT_EDITABLE);
    const deny = Array.isArray(perms["deny"]) ? perms["deny"].filter((r) => r !== rule) : [];
    if (!enabled) deny.push(rule);
    settings["permissions"] = { ...perms, deny };
  });

/** Sets the plugin's `enabledPlugins` entry. */
export const setPluginEnabled = (configDir: string, key: string, enabled: boolean): Promise<void> =>
  editSettings(configDir, (settings) => {
    if (settings["enabledPlugins"] !== undefined && !isRecord(settings["enabledPlugins"])) throw new SettingsFileError(NOT_EDITABLE);
    settings["enabledPlugins"] = { ...enabledPlugins(settings), [key]: enabled };
  });

export class SkillExistsError extends Error {}

/**
 * Makes `<skillsDir>/<name>/SKILL.md` from the starting template; refuses a folder that is already
 * there. The name and description are checked by the caller (`newSkillProblem`).
 */
export const createSkill = async (skillsDir: string, name: string, description: string): Promise<string> => {
  const dir = join(skillsDir, name);
  await mkdir(skillsDir, { recursive: true });
  try {
    await mkdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new SkillExistsError(`There is already a skill named ${name} there.`);
    throw e;
  }
  const path = join(dir, "SKILL.md");
  await writeFile(path, newSkillFile(name, description), { encoding: "utf8", flag: "wx" });
  return path;
};

export interface EnabledPlugin {
  readonly name: string;
  /** Folders of commands and of skills: the default ones and those its plugin.json names. */
  readonly commandDirs: ReadonlyArray<string>;
  readonly skillDirs: ReadonlyArray<string>;
}

/** `sub` and the manifest's own paths (one or a list), inside the plugin's folder only. */
const componentDirs = (root: string, sub: string, declared: unknown): string[] => {
  const own = (Array.isArray(declared) ? declared : [declared]).filter((p): p is string => typeof p === "string");
  return [...new Set([sub, ...own].map((p) => resolve(root, p)))].filter((p) => p === resolve(root) || inside(resolve(root), p));
};

/** The plugins a chat in `cwd` loads: switched on in the config, or by the project's own settings. */
export const enabledPluginsFor = async (configDir: string, cwd: string): Promise<ReadonlyArray<EnabledPlugin>> => {
  const project = join(cwd, ".claude");
  const on: Record<string, unknown> = {
    ...enabledPlugins(await readSettings(configDir)),
    ...enabledPlugins(await readSettings(project)),
    ...enabledPlugins(await readSettings(project, "settings.local.json")),
  };
  const out: EnabledPlugin[] = [];
  for (const p of await installedPlugins(configDir)) {
    if (on[p.key] !== true) continue;
    const manifest = await readJson(join(p.installPath, ".claude-plugin", "plugin.json"));
    const m = isRecord(manifest) ? manifest : {};
    out.push({
      name: p.name,
      commandDirs: componentDirs(p.installPath, "commands", m["commands"]),
      skillDirs: componentDirs(p.installPath, "skills", m["skills"]),
    });
  }
  return out;
};

/**
 * AFT-612: the install folders of the plugins `keys` names, in the config's installed plugins
 * (a key not installed there is left out). A board run loads exactly these.
 */
export const installedPluginDirs = async (configDir: string, keys: ReadonlyArray<string>): Promise<string[]> => {
  if (keys.length === 0) return [];
  const wanted = new Set(keys);
  return (await installedPlugins(configDir)).filter((p) => wanted.has(p.key)).map((p) => p.installPath);
};

/** AFT-612 / AFT-618: the keys of the owner's user settings a board run keeps (model choice, auth helpers, permission rules). */
export const BOARD_RUN_KEPT_SETTINGS = [
  "model",
  "modelSettings",
  "alwaysThinkingEnabled",
  "effortLevel",
  "attribution",
  "includeCoAuthoredBy",
  "apiKeyHelper",
  "awsAuthRefresh",
  "forceLoginMethod",
] as const;
const BOARD_RUN_KEPT_PERMISSIONS = ["allow", "deny", "ask", "additionalDirectories"] as const;

const stringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v): v is string => typeof v === "string") && value.length > 0 ? [...value] : undefined;

/** AFT-618: restrictive parts of the owner's user `sandbox` block (deny lists only, never permissive flags). */
const boardRunSandboxRestrictions = (sandbox: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(sandbox)) return undefined;
  const kept: Record<string, unknown> = {};
  if (isRecord(sandbox["filesystem"])) {
    const fsKept: Record<string, unknown> = {};
    const denyRead = stringArray(sandbox["filesystem"]["denyRead"]);
    const denyWrite = stringArray(sandbox["filesystem"]["denyWrite"]);
    if (denyRead !== undefined) fsKept["denyRead"] = denyRead;
    if (denyWrite !== undefined) fsKept["denyWrite"] = denyWrite;
    if (Object.keys(fsKept).length > 0) kept["filesystem"] = fsKept;
  }
  if (isRecord(sandbox["network"])) {
    const netKept: Record<string, unknown> = {};
    const deniedDomains = stringArray(sandbox["network"]["deniedDomains"]);
    if (deniedDomains !== undefined) netKept["deniedDomains"] = deniedDomains;
    if (Object.keys(netKept).length > 0) kept["network"] = netKept;
  }
  if (sandbox["strictAllowlist"] === true) kept["strictAllowlist"] = true;
  return Object.keys(kept).length > 0 ? kept : undefined;
};

/**
 * AFT-612 / AFT-618: what a board run keeps of the owner's user `settings.json` (it does not load
 * the user source): the model and its settings, thinking and effort, attribution, non-secret auth
 * helpers (`apiKeyHelper`, `awsAuthRefresh`, `forceLoginMethod`), permission rules, and
 * restrictive sandbox deny lists. Never `enabledPlugins`, `hooks`, marketplaces, `env` (a board
 * run's env is an allowlist, C0 §2), permissive sandbox overrides or a status line. `{}` when the
 * file is absent or not an object.
 */
export const boardRunUserSettings = async (configDir: string): Promise<Record<string, unknown>> => {
  const settings = await readSettings(configDir);
  if (settings === null) return {};
  const out: Record<string, unknown> = {};
  for (const key of BOARD_RUN_KEPT_SETTINGS) if (settings[key] !== undefined) out[key] = settings[key];
  const perms = settings["permissions"];
  if (isRecord(perms)) {
    const kept: Record<string, unknown> = {};
    for (const key of BOARD_RUN_KEPT_PERMISSIONS) if (Array.isArray(perms[key])) kept[key] = perms[key];
    if (Object.keys(kept).length > 0) out["permissions"] = kept;
  }
  const sandbox = boardRunSandboxRestrictions(settings["sandbox"]);
  if (sandbox !== undefined) out["sandbox"] = sandbox;
  return out;
};

/**
 * AFT-612: what Settings shows of board runs' setup: each installed plugin (whether it brings
 * hooks, whether owner chats have it on), and the hook events of the owner's user settings.
 */
export const boardRunCatalog = async (
  configDir: string,
): Promise<{
  installed: Array<{ key: string; name: string; hooks: boolean; enabledForChats: boolean }>;
  userHookEvents: string[];
}> => {
  const settings = await readSettings(configDir);
  const on = enabledPlugins(settings);
  const installed: Array<{ key: string; name: string; hooks: boolean; enabledForChats: boolean }> = [];
  for (const p of await installedPlugins(configDir)) {
    const manifest = await readJson(join(p.installPath, ".claude-plugin", "plugin.json"));
    const m = isRecord(manifest) ? manifest : {};
    installed.push({
      key: p.key,
      name: str(m["name"]) || p.name,
      hooks: m["hooks"] !== undefined || (await exists(join(p.installPath, "hooks", "hooks.json"))),
      enabledForChats: on[p.key] === true,
    });
  }
  const hooks = settings?.["hooks"];
  return { installed, userHookEvents: isRecord(hooks) ? Object.keys(hooks).sort() : [] };
};

/** Whether `key` is an installed plugin. */
export const isInstalledPlugin = async (configDir: string, key: string): Promise<boolean> =>
  (await installedPlugins(configDir)).some((p) => p.key === key);
