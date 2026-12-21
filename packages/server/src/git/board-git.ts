import type { BoardGit, ProjectGitStatus } from "@aftermath/contracts";
import { Effect } from "effect";
import { cardSyncCardOf, type GitRefMoveRow } from "../db/git-ref-moves.js";
import { gitBaseEnv } from "./env.js";
import { type RemoteRunError, runRemoteGit } from "./remote.js";
import { projectGitStatusWithContext } from "./status.js";
import { syncDecision, undoneSync } from "./sync.js";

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
  /**
   * The newest move of the checkout's own branch (the undo hold reads it, never `last`: a card's
   * update from main is a move of another ref). Absent: `last`.
   */
  readonly lastOnHead?: GitRefMoveRow | null;
  /** The last move is a card's update from main and that card has a live run: Undo would be refused. */
  readonly lastCardLive?: boolean;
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
  else if (i.heads !== null && undoneSync(i.lastOnHead === undefined ? i.last : i.lastOnHead, i.heads)) {
    note = "last sync was undone";
  }
  // A card's update from main (`card-sync.ts`) is undone in its worktree: its branch must still
  // point at the merge.
  const canUndo =
    i.last !== null &&
    ((i.last.reason === "sync" && i.heads !== null && i.heads.ref === i.last.ref && i.heads.head === i.last.newSha) ||
      (i.last.reason.startsWith("card-sync:") && i.lastRefHead === i.last.newSha && i.lastCardLive !== true));
  return { status: i.status, note, fetchPaused: i.fetchPaused, canUndo };
};

/** `git rev-list --count <base>..HEAD` per card (> 0 only); skips cards already on `headSha`, dedups shared bases, and runs concurrently. */
const baseBehindOf = (realRoot: string, headSha: string, bases: ReadonlyArray<CardBase>) =>
  Effect.gen(function* () {
    const out = new Map<string, number>();
    const uniqueShas = new Set<string>();
    for (const b of bases) {
      if (FULL_SHA.test(b.baseSha) && b.baseSha !== headSha) uniqueShas.add(b.baseSha);
    }
    if (uniqueShas.size === 0) return out;
    const env = gitBaseEnv();
    const counts = new Map<string, number>();
    yield* Effect.forEach(
      [...uniqueShas],
      (sha) =>
        runRemoteGit(realRoot, ["rev-list", "--count", `${sha}..HEAD`, "--"], env, {
          mode: "local",
          readOnly: true,
        }).pipe(
          Effect.map((s) => Number.parseInt(s.trim(), 10)),
          Effect.catch((_: RemoteRunError) => Effect.succeed(0)),
          Effect.tap((n) =>
            Effect.sync(() => {
              if (Number.isSafeInteger(n) && n > 0) counts.set(sha, n);
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    for (const b of bases) {
      const n = counts.get(b.baseSha);
      if (n !== undefined) out.set(b.cardId, n);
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
    /** The project's newest move of one ref (`GitRefMoves.lastOnRef`); absent: `last` stands in. */
    readonly lastOnRef?: (ref: string) => Effect.Effect<GitRefMoveRow | null>;
    /** Whether a card has a live run (a card's update from main is not offered for Undo then). */
    readonly cardLive?: (cardId: string) => boolean;
  },
): Effect.Effect<{ readonly git: BoardGit; readonly baseBehind: ReadonlyMap<string, number> }> =>
  Effect.gen(function* () {
    const rich = yield* projectGitStatusWithContext(root).pipe(
      Effect.catch(() =>
        Effect.succeed({ status: { state: "no-git" as const }, realRoot: null, headSha: "", branchRef: "" }),
      ),
    );
    const { status, realRoot, headSha, branchRef } = rich;
    // Reuse `realRoot`, `headSha`, and `branchRef` from status instead of repeating `projectReadContext` + `readHeads`.
    const needUpstream = realRoot !== null && status.state === "branch" && status.upstream !== null;
    const needLastRef = realRoot !== null && opts.last !== null && opts.last.reason.startsWith("card-sync:");
    const [upstreamSha, lastRefHead, lastOnHead, baseBehind] = yield* Effect.all(
      [
        needUpstream ? refHead(realRoot, "@{upstream}") : Effect.succeed(null),
        needLastRef && opts.last !== null ? refHead(realRoot, opts.last.ref) : Effect.succeed(null),
        branchRef.startsWith("refs/heads/") && opts.lastOnRef !== undefined
          ? opts.lastOnRef(branchRef)
          : Effect.succeed(undefined),
        realRoot !== null && FULL_SHA.test(headSha)
          ? baseBehindOf(realRoot, headSha, opts.bases)
          : Effect.succeed(new Map<string, number>()),
      ],
      { concurrency: "unbounded" },
    );
    const heads =
      realRoot !== null && (branchRef !== "" || headSha !== "")
        ? { ref: branchRef, head: headSha, upstream: upstreamSha ?? "" }
        : null;
    const lastCard = opts.last === null ? null : cardSyncCardOf(opts.last.reason);
    const git = boardGitLine({
      status,
      heads,
      last: opts.last,
      syncEnabled: opts.syncEnabled,
      fetchPaused: opts.fetchPaused,
      lastRefHead,
      ...(lastOnHead === undefined ? {} : { lastOnHead }),
      lastCardLive: lastCard !== null && opts.cardLive !== undefined && opts.cardLive(lastCard),
    });
    return { git, baseBehind };
  });
