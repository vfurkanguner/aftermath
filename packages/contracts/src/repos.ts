import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { WorktreeError } from "./board.js";
import { FoundRepo } from "./access.js";
import { NonNegativeInt, Project, Thread } from "./domain.js";
import { DbError, NotFound, NotGitRepo } from "./errors.js";
import { ScmRefused } from "./scm.js";

/*
 * Several repositories in one project. The project's own folder is its first repository and keeps
 * the project's id; every other one has an id of its own, which every Git call takes in place of a
 * project id. A thread that may change more than one works in a worktree of each, under one branch name.
 */

/** `add_repo`: the agent asks to change one more of them. The owner is asked every time. */
export const REPOS_SERVER_NAME = "aftermath-repos";
export const ADD_REPO_TOOL_NAME = "add_repo";
export const ADD_REPO_TOOL = `mcp__${REPOS_SERVER_NAME}__${ADD_REPO_TOOL_NAME}`;
const ASK_REPO_MAX = 80;
const ASK_WHY_MAX = 200;
/** What it asks, for the owner to read: one line each, the reason closed as a sentence. */
export const addRepoAsk = (input: unknown): { readonly repo: string; readonly why: string } => {
  const said = (key: string, max: number): string => {
    const value = typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : undefined;
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
  };
  const why = said("why", ASK_WHY_MAX);
  return { repo: said("repo", ASK_REPO_MAX) || "another repository", why: why === "" || /[.!?]$/.test(why) ? why : `${why}.` };
};

/** The most repositories one project holds. */
export const PROJECT_REPOS_MAX = 12;
export const ProjectRepoDetails = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  /** The branch its folder is on; null: none, or not readable. */
  branch: Schema.NullOr(Schema.String),
  /** Nothing is at `path` any more. */
  missing: Schema.Boolean,
});
export type ProjectRepoDetails = typeof ProjectRepoDetails.Type;

export const ProjectRepos = Schema.Struct({
  repos: Schema.Array(ProjectRepoDetails),
  /** Pull requests of one thread merge together, once every one passes. */
  mergeTogether: Schema.Boolean,
  /** The repository whose pull request merges first. */
  mergeFirst: Schema.String,
});
export type ProjectRepos = typeof ProjectRepos.Type;

/** `registered`: it is in this project already (`MoveProjectRepo`: in the app already); `too-many`: `PROJECT_REPOS_MAX`; `main`: the project's own folder cannot leave it. */
export class RepoRefused extends Schema.TaggedError<RepoRefused>()("RepoRefused", {
  reason: Schema.Literals(["registered", "too-many", "main", "general", "no-worktree"]),
}) {}

const Errors = Schema.Union([NotFound, NotGitRepo, RepoRefused, DbError]);
const PullErrors = Schema.Union([NotFound, ScmRefused, DbError]);

export const RepoRpcs = RpcGroup.make(
  /** The repositories in a folder: itself, or those up to two levels below it, last changed first. */
  Rpc.make("FindReposIn", {
    payload: { path: Schema.String },
    success: Schema.Struct({ path: Schema.String, repos: Schema.Array(FoundRepo) }),
    error: Schema.Union([NotGitRepo, DbError]),
  }),
  /** A project of these folders, the first one its own. */
  Rpc.make("CreateRepoProject", {
    payload: { name: Schema.String, paths: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(PROJECT_REPOS_MAX)) },
    success: Project,
    error: Errors,
  }),
  Rpc.make("ReadProjectRepos", { payload: { projectId: Schema.String }, success: ProjectRepos, error: Errors }),
  Rpc.make("AddProjectRepo", { payload: { projectId: Schema.String, path: Schema.String }, success: ProjectRepos, error: Errors }),
  /** The folder and the threads that changed it stay. */
  Rpc.make("RemoveProjectRepo", { payload: { projectId: Schema.String, repoId: Schema.String }, success: ProjectRepos, error: Errors }),
  /** "Find folder": where a moved repository is now. */
  Rpc.make("MoveProjectRepo", { payload: { projectId: Schema.String, repoId: Schema.String, path: Schema.String }, success: ProjectRepos, error: Errors }),
  Rpc.make("SetRepoMerging", {
    payload: { projectId: Schema.String, together: Schema.optionalKey(Schema.Boolean), first: Schema.optionalKey(Schema.String) },
    success: ProjectRepos,
    error: Errors,
  }),
  /** One more repository of the project for a thread that works in worktrees. */
  Rpc.make("AddThreadRepo", {
    payload: { threadId: Schema.String, repoId: Schema.String },
    success: Thread,
    error: Schema.Union([NotFound, RepoRefused, WorktreeError, DbError]),
  }),
  /** What "Open pull requests" would open: the repositories the thread changed, in merge order. */
  Rpc.make("PlanThreadPulls", {
    payload: { threadId: Schema.String },
    success: Schema.Struct({ title: Schema.String, together: Schema.Boolean, repos: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) }),
    error: PullErrors,
  }),
  /** Commits what is uncommitted, pushes each branch and opens its pull request. Safe to ask again after a failure. */
  Rpc.make("OpenThreadPulls", { payload: { threadId: Schema.String, title: Schema.String }, success: Thread, error: PullErrors }),
  /** "Merge both", "Try again": the owner says that they merge once nothing failed. */
  Rpc.make("MergeThreadPulls", { payload: { threadId: Schema.String }, success: Thread, error: PullErrors }),
  /** The agent repairs a failed check or a conflict; its changes are pushed when the turn ends. */
  Rpc.make("FixThreadPull", { payload: { threadId: Schema.String, repoId: Schema.String }, success: Thread, error: PullErrors }),
  /** What the thread changed since goes into the pull request. */
  Rpc.make("PushThreadPull", { payload: { threadId: Schema.String, repoId: Schema.String }, success: Thread, error: PullErrors }),
  /** Undoes a merge with a pull request of its own. */
  Rpc.make("TakeBackThreadPull", { payload: { threadId: Schema.String, repoId: Schema.String }, success: Thread, error: PullErrors }),
);

/** How many files a repository's part of something holds. */
export const RepoFiles = Schema.Struct({ id: Schema.String, name: Schema.String, files: NonNegativeInt });
export type RepoFiles = typeof RepoFiles.Type;
