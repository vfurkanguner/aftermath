import { basename } from "node:path";
import { NotFound, type Project, PROJECT_REPOS_MAX, type ProjectRepos, RepoRefused } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { gitRoot, projectHead } from "../chat/git.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";

/*
 * Several repositories in one project (see `db/project-repos-schema.ts`): the owner's list of them,
 * and how their pull requests merge.
 */

const mergeKey = (projectId: string) => `repos.merge.${projectId}`;

interface Merging {
  readonly together: boolean;
  readonly first: string | null;
}

/** How the project's pull requests merge; together unless the owner turned it off. */
export const mergingOf = (projectId: string): Effect.Effect<Merging, never, SqlClient.SqlClient> =>
  Settings.get(mergeKey(projectId)).pipe(
    Effect.map((stored) => {
      try {
        const v = JSON.parse(Option.getOrElse(stored, () => "{}")) as { together?: unknown; first?: unknown };
        return { together: v.together !== false, first: typeof v.first === "string" ? v.first : null };
      } catch {
        return { together: true, first: null };
      }
    }),
  );

const projectOf = (projectId: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.get(projectId);
    if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
    if (project.value.kind === "general") return yield* Effect.fail(new RepoRefused({ reason: "general" }));
    return project.value;
  });

/** The project's repositories, its own folder first. */
export const reposOf = (p: Project) => p.repos ?? [{ id: p.id, name: basename(p.path), path: p.path }];

const repoOf = (project: Project, repoId: string) => {
  const repo = reposOf(project).find((r) => r.id === repoId);
  return repo === undefined ? Effect.fail(new NotFound({ what: "repository", id: repoId })) : Effect.succeed(repo);
};

export const read = (projectId: string) =>
  Effect.gen(function* () {
    const project = yield* projectOf(projectId);
    const merging = yield* mergingOf(projectId);
    const repos = yield* Effect.forEach(
      reposOf(project),
      (r) => Effect.map(projectHead(r.path), (head) => ({ ...r, branch: head.state === "branch" ? head.name : null, missing: head.state === "missing" })),
      { concurrency: 4 },
    );
    return {
      repos,
      mergeTogether: merging.together,
      mergeFirst: repos.some((r) => r.id === merging.first) ? merging.first! : project.id,
    } satisfies ProjectRepos;
  });

export const add = (projectId: string, path: string) =>
  Effect.gen(function* () {
    const project = yield* projectOf(projectId);
    const root = yield* gitRoot(path);
    const repos = reposOf(project);
    if (repos.some((r) => r.path === root)) return yield* Effect.fail(new RepoRefused({ reason: "registered" }));
    if (repos.length >= PROJECT_REPOS_MAX) return yield* Effect.fail(new RepoRefused({ reason: "too-many" }));
    yield* Projects.linkRepo(project.id, (yield* Projects.insertRepo(root)).id);
  });

/** Nothing is stored unless every folder is a repository. A folder that is a project already becomes this one. */
export const create = (name: string, paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const roots = [...new Set(yield* Effect.forEach(paths, gitRoot))];
    const called = name.trim() === "" ? basename(roots[0]!) : name.trim();
    const project = yield* Projects.insertOrGet({ name: called, path: roots[0]! });
    if (project.name !== called) yield* Projects.setName(project.id, called);
    const have = new Set(reposOf(project).map((r) => r.path));
    for (const root of roots) if (!have.has(root)) yield* Projects.linkRepo(project.id, (yield* Projects.insertRepo(root)).id);
    return yield* projectOf(project.id);
  });

export const remove = (projectId: string, repoId: string) =>
  Effect.gen(function* () {
    yield* repoOf(yield* projectOf(projectId), repoId);
    if (repoId === projectId) return yield* Effect.fail(new RepoRefused({ reason: "main" }));
    yield* Projects.unlinkRepo(projectId, repoId);
  });

export const move = (projectId: string, repoId: string, path: string) =>
  Effect.gen(function* () {
    yield* repoOf(yield* projectOf(projectId), repoId);
    if (!(yield* Projects.setPath(repoId, yield* gitRoot(path)))) return yield* Effect.fail(new RepoRefused({ reason: "registered" }));
  });

export const setMerging = (projectId: string, change: { readonly together?: boolean | undefined; readonly first?: string | undefined }) =>
  Effect.gen(function* () {
    const project = yield* projectOf(projectId);
    if (change.first !== undefined) yield* repoOf(project, change.first);
    const now = yield* mergingOf(projectId);
    yield* Settings.set(mergeKey(projectId), JSON.stringify({ together: change.together ?? now.together, first: change.first ?? now.first }));
  });
