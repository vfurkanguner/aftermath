import { homedir } from "node:os";
import { join } from "node:path";
import { newSkillProblem, NotFound, PLUGIN_KEY_RE, SettingsWriteFailed, SKILL_NAME_RE, SkillInvalid, SkillsRpcs } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Projects from "../db/projects.js";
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
import { dbBoundary } from "./chat.js";

/**
 * Skills and Plugins (UI v2; host-only: the owner's own window). `home` is a test seam: the home
 * whose `.claude` is read and written (an e2e launch runs on a scratch HOME already).
 */
export const makeSkillsHandlers = (opts: { readonly home?: string } = {}) =>
  SkillsRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const configDir = () => join(opts.home ?? homedir(), ".claude");
      const writeFailed = (e: unknown) =>
        new SettingsWriteFailed({ message: e instanceof SettingsFileError ? e.message : "Could not write ~/.claude/settings.json." });
      return {
        ListSkills: () =>
          Effect.gen(function* () {
            const projects = yield* Projects.list().pipe(Effect.provideService(SqlClient.SqlClient, sql));
            const skills = yield* Effect.promise(() => listSkills({ configDir: configDir(), projects }));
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
      };
    }),
  );
