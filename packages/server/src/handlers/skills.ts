import { homedir } from "node:os";
import { join } from "node:path";
import {
  newSkillProblem,
  NotFound,
  PLUGIN_KEY_RE,
  PluginRepoFailed,
  pluginRepoSourceProblem,
  SettingsWriteFailed,
  SKILL_NAME_RE,
  SkillInvalid,
  SkillsRpcs,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Projects from "../db/projects.js";
import * as SkillUses from "../db/skill-uses.js";
import {
  createSkill,
  isInstalledPlugin,
  listPlugins,
  listSkills,
  SettingsFileError,
  SkillExistsError,
  setPluginEnabled,
  setSkillEnabled,
} from "../skills/service.js";
import { knownMarketplaces, marketplaceAddArgs, type PluginCliResult, type PluginCliRun, runPluginCli } from "../skills/plugin-repo.js";
import { cliEnv } from "../accounts/account-cli.js";
import { dbBoundary } from "./chat.js";

/**
 * Skills and Plugins (UI v2; host-only: the owner's own window). `home` is a test seam: the home
 * whose `.claude` is read and written (an e2e launch runs on a scratch HOME already).
 */
export interface SkillsHandlerOptions {
  readonly home?: string;
  /** The Claude CLI "Add from a repo" runs (`claudeCliFile`), or null when none may run. */
  readonly claudeCli?: () => string | null;
  /** Test seam: runs the CLI. */
  readonly runCli?: (run: PluginCliRun) => Promise<PluginCliResult>;
}

export const makeSkillsHandlers = (opts: SkillsHandlerOptions = {}) =>
  SkillsRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const configDir = () => join(opts.home ?? homedir(), ".claude");
      /** One "Add from a repo" at a time: two clones of the same marketplace would race on its folder. */
      let adding = false;
      const writeFailed = (e: unknown) =>
        new SettingsWriteFailed({ message: e instanceof SettingsFileError ? e.message : "Could not write ~/.claude/settings.json." });
      return {
        ListSkills: () =>
          Effect.gen(function* () {
            const projects = yield* Projects.list().pipe(Effect.provideService(SqlClient.SqlClient, sql));
            const listed = yield* Effect.promise(() => listSkills({ configDir: configDir(), projects }));
            const uses = yield* SkillUses.usesSince(Date.now() - SkillUses.SKILL_USES_DAYS * 86_400_000).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            const skills = listed.map((s) => ({ ...s, uses30d: uses.get(s.name) ?? 0 }));
            return { skills };
          }).pipe(dbBoundary("ListSkills")),
        SetSkillEnabled: ({ name, enabled }) =>
          Effect.gen(function* () {
            if (!SKILL_NAME_RE.test(name)) return yield* Effect.fail(new NotFound({ what: "skill", id: name.slice(0, 130) }));
            yield* Effect.tryPromise({ try: () => setSkillEnabled(configDir(), name, enabled), catch: writeFailed });
          }).pipe(dbBoundary("SetSkillEnabled")),
        CreateSkill: ({ name, description, projectId }) =>
          Effect.gen(function* () {
            const problem = newSkillProblem(name, description);
            if (problem !== null) return yield* Effect.fail(new SkillInvalid({ message: problem }));
            let project: { readonly id: string; readonly name: string; readonly path: string } | null = null;
            if (projectId !== undefined) {
              const found = yield* Projects.get(projectId).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
              if (Option.isNone(found)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
              project = found.value;
            }
            const dir = project === null ? join(configDir(), "skills") : join(project.path, ".claude", "skills");
            const path = yield* Effect.tryPromise({
              try: () => createSkill(dir, name, description),
              catch: (e) => new SkillInvalid({ message: e instanceof SkillExistsError ? e.message : "Could not write the skill's SKILL.md." }),
            });
            return {
              name,
              description: description.trim().replace(/\s+/g, " "),
              scope: project === null ? ("personal" as const) : ("project" as const),
              source: project === null ? "Personal" : project.name,
              ...(project === null ? {} : { projectId: project.id }),
              path,
              enabled: true,
            };
          }).pipe(dbBoundary("CreateSkill")),
        ListPlugins: () => Effect.promise(() => listPlugins(configDir())).pipe(dbBoundary("ListPlugins")),
        SetPluginEnabled: ({ key, enabled }) =>
          Effect.gen(function* () {
            const known = PLUGIN_KEY_RE.test(key) && (yield* Effect.promise(() => isInstalledPlugin(configDir(), key)));
            if (!known) return yield* Effect.fail(new NotFound({ what: "plugin", id: key.slice(0, 260) }));
            yield* Effect.tryPromise({ try: () => setPluginEnabled(configDir(), key, enabled), catch: writeFailed });
          }).pipe(dbBoundary("SetPluginEnabled")),
        AddPluginRepo: ({ source }) =>
          Effect.gen(function* () {
            const problem = pluginRepoSourceProblem(source);
            if (problem !== null) return yield* Effect.fail(new PluginRepoFailed({ reason: "invalid", message: problem }));
            const file = opts.claudeCli?.() ?? null;
            if (file === null) {
              return yield* Effect.fail(new PluginRepoFailed({ reason: "no-cli", message: "Claude Code is not available on this Mac, so it cannot add plugins." }));
            }
            if (adding) return yield* Effect.fail(new PluginRepoFailed({ reason: "busy", message: "Another repository is being added. Try again when it is done." }));
            adding = true;
            const env: NodeJS.ProcessEnv = { ...cliEnv(), HOME: opts.home ?? homedir() };
            // The CLI writes the owner's own ~/.claude, the one Plugins reads.
            delete env["CLAUDE_CONFIG_DIR"];
            const { before, result } = yield* Effect.gen(function* () {
              const before = yield* Effect.promise(() => knownMarketplaces(configDir()));
              const result = yield* Effect.promise(() => (opts.runCli ?? runPluginCli)({ file, args: marketplaceAddArgs(source.trim()), env }));
              return { before, result };
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  adding = false;
                }),
              ),
            );
            if (!result.ok) return yield* Effect.fail(new PluginRepoFailed({ reason: "failed", message: result.message }));
            const after = yield* Effect.promise(() => knownMarketplaces(configDir()));
            const marketplaces = [...after].filter((m) => !before.has(m));
            const list = yield* Effect.promise(() => listPlugins(configDir()));
            const added = new Set(marketplaces);
            return { marketplaces, plugins: list.discover.filter((p) => added.has(p.marketplace)) };
          }).pipe(dbBoundary("AddPluginRepo")),
      };
    }),
  );
