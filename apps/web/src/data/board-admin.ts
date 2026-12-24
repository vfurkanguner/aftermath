import type { BoardIcon, DryRunEvent, DryRunStep, Project } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { actionErrorCopy } from "./board";
import { call } from "./connection";

/*
 * UI v3 P8a: the board's own row (archive, icon, duplicate) and the setup's dry run. Each change
 * comes back through the workspace (its projects), so callers read the board from the store.
 */

type Result<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: string };

const tagOf = (e: unknown): string | null =>
  typeof e === "object" && e !== null && "_tag" in e && typeof (e as { _tag: unknown })._tag === "string" ? (e as { _tag: string })._tag : null;

export const setBoardArchived = async (projectId: string, archived: boolean): Promise<Result<Project>> => {
  const r = await call((c) => c.SetBoardArchived({ projectId, archived }));
  return r.ok ? { ok: true, value: r.value } : { ok: false, error: actionErrorCopy(r.error) };
};

const REMOVE_REFUSED = {
  busy: "Something in this project is still running. Stop it first, then remove the project.",
  shared: "This project is shared with an organization, so it can't be removed from here.",
} as const;

/** Removes the project from Aftermath; its folder stays on disk. `keepThreads` moves what it can to the daily threads. */
export const removeProject = async (projectId: string, keepThreads: boolean): Promise<Result<{ readonly threadsKept: number }>> => {
  const r = await call((c) => c.RemoveProject({ projectId, keepThreads }));
  if (r.ok) return { ok: true, value: r.value };
  if (tagOf(r.error) === "ProjectRemoveRefused") return { ok: false, error: REMOVE_REFUSED[(r.error as { reason: "busy" | "shared" }).reason] };
  return { ok: false, error: actionErrorCopy(r.error) };
};

export const setBoardIcon = async (projectId: string, icon: BoardIcon | null): Promise<Result<Project>> => {
  const r = await call((c) => c.SetBoardIcon({ projectId, icon }));
  return r.ok ? { ok: true, value: r.value } : { ok: false, error: actionErrorCopy(r.error) };
};

export const DUPLICATE_COPY = {
  notGit: "That folder is not a git checkout.",
  taken: "A board already runs that folder. Pick another checkout of the repository.",
} as const;

/**
 * "Duplicate board": the owner picks another checkout of the repository (one board per checkout);
 * null when the pick was cancelled.
 */
export const duplicateBoard = async (projectId: string, path: string): Promise<Result<Project>> => {
  const r = await call((c) => c.DuplicateBoard({ projectId, path }));
  if (r.ok) return { ok: true, value: r.value };
  if (tagOf(r.error) === "BoardDuplicateRefused") {
    const reason = (r.error as { reason?: string }).reason;
    return { ok: false, error: reason === "taken" ? DUPLICATE_COPY.taken : DUPLICATE_COPY.notGit };
  }
  return { ok: false, error: actionErrorCopy(r.error) };
};

/** The steps so far, by index (a later event for an index replaces the earlier). */
export const applyDryRunEvent = (steps: ReadonlyArray<DryRunStep>, event: DryRunEvent): ReadonlyArray<DryRunStep> => {
  if (event.kind !== "step") return steps;
  const next = steps.filter((s) => s.index !== event.step.index);
  next.push(event.step);
  return next.sort((a, b) => a.index - b.index);
};

export const DRY_RUN_BUSY_COPY = "A dry run of this board is already going.";

/**
 * Runs the board's dry run, calling `onEvent` for each event. Resolves with null when the run
 * ended (its `done` event came), or the error copy. Aborting `signal` stops it (the server removes
 * its worktree).
 */
export const runDryRun = async (
  projectId: string,
  onEvent: (e: DryRunEvent) => void,
  signal: AbortSignal,
  edits: { readonly worktreeSetup?: string | undefined; readonly mergeChecks?: ReadonlyArray<string> | undefined } = {},
): Promise<string | null> => {
  const stop = Effect.callback<void>((resume) => {
    if (signal.aborted) resume(Effect.void);
    else signal.addEventListener("abort", () => resume(Effect.void), { once: true });
  });
  const r = await call((c) =>
    c
      .DryRunBoardSetup({
        projectId,
        ...(edits.worktreeSetup === undefined ? {} : { worktreeSetup: edits.worktreeSetup }),
        ...(edits.mergeChecks === undefined ? {} : { mergeChecks: [...edits.mergeChecks] }),
      })
      .pipe(
      Stream.interruptWhen(stop),
      Stream.runForEach((e) => Effect.sync(() => onEvent(e))),
    ),
  );
  if (r.ok) return null;
  if (tagOf(r.error) === "DryRunBusy") return DRY_RUN_BUSY_COPY;
  return signal.aborted ? null : actionErrorCopy(r.error);
};
