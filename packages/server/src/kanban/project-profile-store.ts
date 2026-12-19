import { existsSync } from "node:fs";
import { join } from "node:path";
import { type MergeSettings, PROJECT_PROFILE_KEY_PREFIX, type ProjectProfile } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";
import { defaultMergeChecks } from "./merge-queue.js";
import { type ManagerProbe, resolveProjectManager } from "./package-manager-pin.js";
import { detectProfile, EMPTY_PROFILE, parseStoredProfile } from "./project-profile.js";

/** AFT-562: a project's profile as the merge queue and the Merge settings read it. */
export interface ProjectProfileState {
  /** The profile in use: the owner's edit, else the detected one. */
  readonly profile: ProjectProfile;
  /** What the checkout shows now (`EMPTY_PROFILE` when it is gone). */
  readonly detected: ProjectProfile;
  /** Whether the owner's edit is stored. */
  readonly edited: boolean;
  /** The project's default merge checks (`defaultMergeChecks` of `profile`). */
  readonly defaultChecks: ReadonlyArray<string>;
  /** AFT-576: the pinned package manager the board runs, and how (null: none). */
  readonly pinned: PinnedManagerView | null;
}

export type PinnedManagerView = NonNullable<MergeSettings["pinnedPackageManager"]>;

/** The checkout's pin as Settings shows it. */
export const pinnedManagerView = async (root: string, probe?: ManagerProbe): Promise<PinnedManagerView | null> => {
  const res = await resolveProjectManager(root, probe);
  if (res.kind === "unpinned") return null;
  const runner = res.kind === "corepack" ? "corepack" : res.kind === "on-path" || res.kind === "self-switch" ? "path" : "unavailable";
  return { name: res.pin.name, version: res.pin.version, source: res.pin.source, runner };
};

/**
 * The project's profile: detected from its checkout on every read (a few file reads; a repo that
 * adds turbo is seen at once), unless the owner stored an edit (`project.profile.<projectId>`).
 */
export const projectProfileState = (projectId: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.get(projectId);
    const root = Option.isSome(project) ? project.value.path : null;
    const detected = root === null ? EMPTY_PROFILE : yield* detectProfile(root);
    const pinned = root === null ? null : yield* Effect.promise(() => pinnedManagerView(root).catch(() => null));
    return yield* profileStateFrom(projectId, root, detected, pinned);
  });

/**
 * `projectProfileState` from a detection already made (UI v3 board setup keeps its scan): the
 * owner's stored edit, else `detected`, and the defaults it gives. Needs the SQL client.
 */
export const profileStateFrom = (projectId: string, root: string | null, detected: ProjectProfile, pinned: PinnedManagerView | null) =>
  Effect.gen(function* () {
    const stored = parseStoredProfile(yield* Settings.get(projectKey(PROJECT_PROFILE_KEY_PREFIX, projectId)));
    const profile = stored ?? detected;
    const exists = (rel: string) => root !== null && existsSync(join(root, rel));
    return { profile, detected, edited: stored !== null, defaultChecks: defaultMergeChecks(profile, exists), pinned } satisfies ProjectProfileState;
  });
