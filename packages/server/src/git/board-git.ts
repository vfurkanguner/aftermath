import type { BoardGit, ProjectGitStatus } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { GitRefMoveRow } from "../db/git-ref-moves.js";
import { gitBaseEnv } from "./env.js";
import { type RemoteRunError, runRemoteGit } from "./remote.js";
import { projectGitStatus } from "./status.js";
import { readHeads, syncDecision, undoneSync } from "./sync.js";
import { projectReadContext } from "./worktree.js";

/*
 * C2 §5: the board header's git line and the cards' stale bases, read in the background (after a
 * fetch, a sync, an undo or a card start) and kept by the engine (`setGit`), never on the snapshot
 * path. Local reads only, no lock: a read racing a move shows the old or the new state and the
 * move's own refresh follows.
 */

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A card's live worktree base, outside Done. */
export type CardBase = { readonly cardId: string; readonly baseSha: string };

export type BoardGitInputs = {
  readonly status: ProjectGitStatus;
  readonly heads: { readonly ref: string; readonly head: string; readonly upstream: string } | null;
  readonly last: GitRefMoveRow | null;
  readonly syncEnabled: boolean;
  readonly fetchPaused: boolean;
  /** The last move's ref as it points now, when the last move is a card's update from main (else null). */
  readonly lastRefHead?: string | null;
};

/**
 * The line (pure). `note`: why the checkout was not fast-forwarded (the sync's own words), null
 * when up to date or when a sync is about to move it. `canUndo`: the last move is a sync and the
 * branch still points where it left it (a dirty tree still offers it: the refusal says why).
 */
export const boardGitLine = (i: BoardGitInputs): BoardGit => {
  const decision = syncDecision(i.status);
  let note: string | null = null;
  if (decision.kind === "skip") note = decision.reason === "up to date" ? null : decision.reason;
  else if (!i.syncEnabled) note = "sync is off";
  else if (i.heads !== null && undoneSync(i.last, i.heads)) note = "last sync was undone";
  // A card's update from main (`card-sync.ts`) is undone in its worktree: its branch must still
  // point at the merge.
  const canUndo =
    i.last !== null &&
    ((i.last.reason === "sync" && i.heads !== null && i.heads.ref === i.last.ref && i.heads.head === i.last.newSha) ||
      (i.last.reason.startsWith("card-sync:") && i.lastRefHead === i.last.newSha));
  return { status: i.status, note, fetchPaused: i.fetchPaused, canUndo };
};

/** `git rev-list --count <base>..HEAD` per card (> 0 only); a card git cannot answer for is left out. */
const baseBehindOf = (realRoot: string, bases: ReadonlyArray<CardBase>) =>
  Effect.gen(function* () {
    const out = new Map<string, number>();
    const env = gitBaseEnv();
    for (const b of bases) {
      if (!FULL_SHA.test(b.baseSha)) continue;
      const n = yield* runRemoteGit(realRoot, ["rev-list", "--count", `${b.baseSha}..HEAD`, "--"], env, {
        mode: "local",
        readOnly: true,
      }).pipe(
        Effect.map((s) => Number.parseInt(s.trim(), 10)),
        Effect.catch((_: RemoteRunError) => Effect.succeed(0)),
      );
      if (Number.isSafeInteger(n) && n > 0) out.set(b.cardId, n);
    }
    return out;
  });

/** Where `ref` points now (a full sha), or null. */
const refHead = (realRoot: string, ref: string) =>
  runRemoteGit(realRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], gitBaseEnv(), { mode: "local", readOnly: true }).pipe(
    Effect.map((s) => (FULL_SHA.test(s.trim()) ? s.trim() : null)),
    Effect.catch((_: RemoteRunError) => Effect.succeed(null)),
  );

/** Reads the project's git line and its cards' stale bases from the checkout at `root`. */
export const readBoardGit = (
  root: string,
  opts: {
    readonly last: GitRefMoveRow | null;
    readonly syncEnabled: boolean;
    readonly fetchPaused: boolean;
    readonly bases: ReadonlyArray<CardBase>;
  },
): Effect.Effect<{ readonly git: BoardGit; readonly baseBehind: ReadonlyMap<string, number> }> =>
  Effect.gen(function* () {
    const status = yield* projectGitStatus(root).pipe(Effect.catch(() => Effect.succeed<ProjectGitStatus>({ state: "no-git" })));
    // No git at all on a project that is not a trusted checkout.
    const context =
      status.state === "no-git" || status.state === "unsafe-repo" ? Option.none() : yield* projectReadContext(root).pipe(Effect.option);
    const heads = Option.isNone(context) ? null : Option.getOrNull(yield* readHeads(context.value.realRoot).pipe(Effect.option));
    const lastRefHead =
      Option.isSome(context) && opts.last !== null && opts.last.reason.startsWith("card-sync:")
        ? yield* refHead(context.value.realRoot, opts.last.ref)
        : null;
    const git = boardGitLine({
      status,
      heads,
      last: opts.last,
      syncEnabled: opts.syncEnabled,
      fetchPaused: opts.fetchPaused,
      lastRefHead,
    });
    const baseBehind =
      Option.isSome(context) && heads !== null && FULL_SHA.test(heads.head)
        ? yield* baseBehindOf(context.value.realRoot, opts.bases)
        : new Map<string, number>();
    return { git, baseBehind };
  });
