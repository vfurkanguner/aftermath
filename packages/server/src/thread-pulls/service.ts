import { basename } from "node:path";
import { NotFound, pullFixMessage, ScmRefused, type Thread, WorktreeError } from "@aftermath/contracts";
import { Cause, Effect, Option, Schedule, Semaphore, Stream } from "effect";
import type { Context, Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Projects from "../db/projects.js";
import * as Pulls from "../db/thread-pulls.js";
import type { StoredPull, StoredPulls } from "../db/thread-pulls.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { isGeneratedPath } from "../git/generated-paths.js";
import * as MergeFlow from "../git/scm/merge-flow.js";
import * as PrPage from "../git/scm/pr-page.js";
import * as Scm from "../git/scm/scm-service.js";
import { commitWorktreeChanges, uncommittedPaths } from "../git/worktree.js";
import { mergingOf } from "../project-repos/service.js";
import { checksSettled, mayMerge, needsOwner, viewOf } from "./state.js";

/*
 * The pull requests of a thread that changed several repositories: opened together, and merged
 * together, in the project's order, once every one passes. GitHub is asked through the owner's
 * `gh`. They exist only because the owner opened them; nothing here is offered to an agent, and
 * nothing merges while the thread works or has changes the pull requests do not.
 */

const LOOK_EVERY_MS = 20_000;
const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });

export interface ThreadPullsDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly now: () => number;
  readonly everyMs?: number | undefined;
  readonly chat: Pick<ChatServiceShape, "threadView" | "sendMessage" | "workspaceChanged" | "activity">;
  /** The engine's git lock of a repository. */
  readonly withGit: <A, E>(projectId: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly testAllowFileProtocol?: boolean;
  readonly log: (line: string) => Effect.Effect<void>;
}

type Answer<A> = Effect.Effect<A, NotFound | ScmRefused>;
export interface ThreadPullsShape {
  readonly plan: (threadId: string) => Answer<{ readonly title: string; readonly together: boolean; readonly repos: ReadonlyArray<{ readonly id: string; readonly name: string }> }>;
  readonly open: (threadId: string, title: string) => Answer<Thread>;
  readonly merge: (threadId: string) => Answer<Thread>;
  readonly fix: (threadId: string, repoId: string) => Answer<Thread>;
  readonly push: (threadId: string, repoId: string) => Answer<Thread>;
  readonly takeBack: (threadId: string, repoId: string) => Answer<Thread>;
  /** One look at every open one (tests; `start` does it by itself). */
  readonly look: Effect.Effect<void>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

interface Place {
  readonly id: string;
  readonly name: string;
  readonly repo: Scm.ScmRepo;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly baseSha: string;
}

export const makeThreadPulls = (deps: ThreadPullsDeps): ThreadPullsShape => {
  const withDb = Effect.provideContext(deps.db);
  const locks = new Map<string, Semaphore.Semaphore>();
  /** One thing at a time for a thread's pull requests. */
  const alone = <A, E>(threadId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      let lock = locks.get(threadId);
      if (lock === undefined) locks.set(threadId, (lock = Semaphore.makeUnsafe(1)));
      return lock.withPermits(1)(effect);
    });

  const asRefused = Effect.mapError((e: WorktreeError | ScmRefused) => (e._tag === "ScmRefused" ? e : refused("git-error", e.detail === undefined || e.detail === "" ? "Git could not do that in this thread's folder" : `Git: ${e.detail}`)));

  /** The thread's folders, its own first. */
  const placesOf = (threadId: string) =>
    Effect.gen(function* () {
      const own = yield* Worktrees.byThread(threadId);
      const thread = yield* Threads.get(threadId);
      const names = new Map((Option.getOrUndefined(thread)?.repos ?? []).map((r) => [r.id, r.name]));
      const rows = [...(Option.isSome(own) ? [own.value] : []), ...(yield* Worktrees.reposOfThread(threadId))];
      const places: Place[] = [];
      for (const w of rows) {
        if (w.state !== "active" || w.origin !== "chat") continue;
        const project = yield* Projects.get(w.projectId);
        if (Option.isNone(project)) continue;
        places.push({
          id: w.projectId,
          name: names.get(w.projectId) ?? basename(project.value.path),
          repo: { projectId: w.projectId, dir: w.path, isProject: false, ...(deps.testAllowFileProtocol === true ? { testAllowFileProtocol: true } : {}) },
          branch: w.branch,
          baseRef: w.baseRef,
          baseSha: w.baseSha,
        });
      }
      return places;
    }).pipe(withDb);

  const headOf = (p: Place) => Scm.scmReadValue(p.repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const uncommitted = (p: Place) => uncommittedPaths(p.repo.dir).pipe(Effect.map((paths) => paths.some((x) => !isGeneratedPath(x))), asRefused);
  /** Whether it has work that is in no pull request: since `sha`, or since the branch was made. */
  const changed = (p: Place, sha: string | null) =>
    Effect.gen(function* () {
      if (yield* uncommitted(p)) return true;
      if (sha !== null) return (yield* headOf(p)) !== sha;
      return (yield* Scm.scmReadValue(p.repo, ["rev-list", "--count", `${p.baseSha}..HEAD`])) !== "0";
    });

  /** Everything in the folder on its branch and pushed: the commit. */
  const pushAll = (p: Place, message: string) =>
    Effect.gen(function* () {
      const target = yield* deps.withGit(
        p.id,
        Effect.gen(function* () {
          if ((yield* MergeFlow.inProgress(p.repo)) !== null) yield* MergeFlow.finish(p.repo, (yield* Scm.readStatus(p.repo)).entries);
          if (yield* uncommitted(p)) yield* commitWorktreeChanges(p.repo.dir, message).pipe(asRefused);
          const at = yield* Scm.pushTarget(p.repo);
          // Never the branch of another name: the pull request is of this one.
          return at.branch === p.branch ? at : yield* Effect.fail(refused("changed", `${p.name} is on another branch now`));
        }),
      );
      yield* Scm.push(p.repo, target);
      return target.sha;
    });

  const threadOf = (threadId: string) =>
    Threads.get(threadId).pipe(withDb, Effect.flatMap(Option.match({ onNone: () => Effect.fail(new NotFound({ what: "thread", id: threadId })), onSome: Effect.succeed })));
  const running = (threadId: string) => deps.chat.threadView(threadId).pipe(Effect.map((t) => t.status !== "idle"), Effect.orElseSucceed(() => true));
  const idle = (threadId: string) => Effect.flatMap(running(threadId), (is) => (is ? Effect.fail(refused("agent-running", "Wait until the thread is done")) : Effect.void));

  const store = (threadId: string, before: StoredPulls | null, next: StoredPulls) =>
    JSON.stringify(before) === JSON.stringify(next) ? Effect.void : Pulls.set(threadId, next).pipe(withDb, Effect.andThen(deps.chat.workspaceChanged));

  /** The set and one of its pull requests, with its folder. */
  const pullOf = (threadId: string, repoId: string) =>
    Effect.gen(function* () {
      yield* threadOf(threadId);
      const set = yield* Pulls.get(threadId).pipe(withDb);
      const pull = set?.pulls.find((p) => p.repoId === repoId);
      if (set === null || pull === undefined) return yield* Effect.fail(new NotFound({ what: "pull request", id: repoId }));
      const place = (yield* placesOf(threadId)).find((p) => p.id === repoId);
      return { set, pull, place };
    });
  const withPlace = (threadId: string, repoId: string) =>
    Effect.flatMap(pullOf(threadId, repoId), ({ set, pull, place }) => (place === undefined ? Effect.fail(refused("no-git", "This thread's folder is gone")) : Effect.succeed({ set, pull, place })));
  const put = (threadId: string, set: StoredPulls, repoId: string, change: Partial<StoredPull>, more: Partial<StoredPulls> = {}) => {
    const next = { ...set, ...more, pulls: set.pulls.map((p) => (p.repoId === repoId ? { ...p, ...change } : p)) };
    return store(threadId, set, next).pipe(Effect.as(next));
  };

  const planOf = (threadId: string) =>
    Effect.gen(function* () {
      const thread = yield* threadOf(threadId);
      const merging = yield* mergingOf(thread.projectId).pipe(withDb);
      const had = yield* Pulls.get(threadId).pipe(withDb);
      const places = yield* placesOf(threadId);
      const first = merging.first ?? thread.projectId;
      const ordered = [...places.filter((p) => p.id === first), ...places.filter((p) => p.id !== first)];
      // While a set is open: what it leaves out.
      const open = had !== null && !had.pulls.every(Pulls.isSettled) ? had : null;
      const repos = yield* Effect.filter(ordered, (p) => outside(p, open, had), { concurrency: 4 });
      return { thread, together: merging.together && (open?.pulls.length ?? 0) + repos.length > 1, repos, had, open };
    });
  /** The commit of each repository that a pull request of the thread last brought in. */
  const doneOf = (s: StoredPulls | null): Readonly<Record<string, string>> => ({ ...s?.done, ...Object.fromEntries((s?.pulls ?? []).flatMap((p) => (p.state === "merged" ? [[p.repoId, p.sha]] : []))) });
  /** Whether a repository has changes that are in no pull request, and none of `open` is for it. */
  const outside = (p: Place, open: StoredPulls | null, had: StoredPulls | null) =>
    open?.pulls.some((x) => x.repoId === p.id) === true ? Effect.succeed(false) : changed(p, doneOf(had)[p.id] ?? null);

  const shaped = { state: "checking", passed: 0, total: 0, note: "", fixing: false, unpushed: false, mergedAt: null, back: null, run: null } as const;

  const open: ThreadPullsShape["open"] = (threadId, title) =>
    alone(
      threadId,
      Effect.gen(function* () {
        const named = title.trim();
        yield* PrPage.checkNewPr({ title: named, reviewers: [] });
        yield* idle(threadId);
        const { together, repos, had, open: going } = yield* planOf(threadId);
        if (going !== null && repos.length === 0) return yield* Effect.fail(refused("not-allowed", "This thread's pull requests are open already"));
        if (repos.length === 0) return yield* Effect.fail(refused("not-allowed", "There is nothing to open a pull request for"));
        // Every branch first: a repository that cannot be pushed to leaves nothing half opened.
        const pushed = yield* Effect.forEach(repos, (p) => pushAll(p, named).pipe(Effect.mapError((e) => refused(e.reason, `${p.name}: ${e.message}`)), Effect.map((sha) => ({ p, sha }))));
        const names = [...(going?.pulls ?? []), ...repos].map((p) => p.name);
        const body = names.length === 1 ? "" : `Part of one change in ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.${together ? " They merge together." : ""}`;
        const pulls: StoredPull[] = [];
        for (const { p, sha } of pushed) {
          const base = p.baseRef?.startsWith("refs/heads/") === true ? p.baseRef.slice("refs/heads/".length) : yield* PrPage.defaultBranch(p.repo);
          // One a try before this left open is taken as it is.
          const pr = (yield* PrPage.openPrOf(p.repo, p.branch)) ?? (yield* PrPage.prCreate(p.repo, { head: p.branch, base, title: named, body, reviewers: [], draft: false }).pipe(Effect.mapError((e) => refused(e.reason, `${p.name}: ${e.message}`))));
          pulls.push({ ...shaped, repoId: p.id, name: p.name, number: pr.number, url: pr.url, branch: p.branch, base, sha, head: sha, pushedAt: deps.now() });
        }
        yield* store(
          threadId,
          had,
          going === null ? { title: named, together, asks: false, agreed: false, pulls, done: doneOf(had) } : { ...going, together, asks: false, agreed: false, more: [], pulls: [...going.pulls, ...pulls] },
        );
        return yield* deps.chat.threadView(threadId);
      }),
    );

  /** How one stands now. What GitHub does not say (no network) stays as it was. */
  const refresh = (pull: StoredPull, place: Place | undefined, busy: boolean) =>
    Effect.gen(function* () {
      if (place === undefined) return pull;
      const seen = pull.state === "merged" || pull.state === "closed" ? pull : viewOf(pull, yield* PrPage.prStanding(place.repo, pull.number), deps.now());
      let next = seen;
      if (next.state === "conflict" && (pull.state !== "conflict" || pull.note === "")) {
        const files = yield* Scm.fetchBase(place.repo, pull.branch, pull.base).pipe(Effect.flatMap((sha) => Scm.conflictsWith(place.repo, sha)), Effect.orElseSucceed(() => []));
        next = { ...next, note: files[0] ?? "" };
      }
      if (next.back !== null && !next.back.merged) next = { ...next, back: yield* finishBack(place, next.back, next.backAt ?? 0) };
      return busy || next.state === "merged" || next.state === "closed" ? { ...next, unpushed: false } : { ...next, unpushed: yield* changed(place, pull.sha) };
    }).pipe(Effect.catchTag("ScmRefused", () => Effect.succeed(pull)));

  /** Merges a pull request that undoes one, once nothing stands against it. */
  const finishBack = (place: Place, back: NonNullable<StoredPull["back"]>, openedAt: number) =>
    Effect.gen(function* () {
      const standing = yield* PrPage.prStanding(place.repo, back.number);
      if (standing.state === "MERGED") return { ...back, merged: true };
      if (standing.state !== "OPEN" || standing.checks.some((c) => c.state === "failed" || c.state === "running")) return back;
      if (!checksSettled(standing.checks.length, deps.now() - openedAt)) return back;
      yield* mergeOne(place, back.number, standing.headSha);
      return { ...back, merged: (yield* PrPage.prStanding(place.repo, back.number)).state === "MERGED" };
    }).pipe(Effect.catchTag("ScmRefused", () => Effect.succeed(back)));

  const mergeOne = (place: Place, number: number, headSha: string) =>
    Effect.gen(function* () {
      const [method] = yield* PrPage.mergeMethods(place.repo);
      // The branch stays: the thread works on it, and nobody asked for it to go.
      yield* PrPage.prMerge(place.repo, { number, headSha, method: method ?? "merge", deleteBranch: false });
    });

  /** One after the other, in their order; the first that does not merge stops the rest. */
  const mergeAll = (threadId: string, start: StoredPulls, places: ReadonlyArray<Place>) =>
    Effect.gen(function* () {
      let set = start;
      for (const { repoId } of start.pulls) {
        const pull = set.pulls.find((p) => p.repoId === repoId)!;
        if (pull.state === "merged" || pull.state === "closed") continue;
        const place = places.find((p) => p.id === repoId);
        if (place === undefined) return;
        const why = yield* mergeOne(place, pull.number, pull.head).pipe(Effect.as(null), Effect.catch((e) => Effect.succeed(e.message)));
        const after = yield* PrPage.prStanding(place.repo, pull.number).pipe(Effect.option);
        const next = Option.isNone(after) ? pull : viewOf(pull, after.value, deps.now());
        const left = next.state !== "merged" && next.state !== "conflict";
        set = yield* put(threadId, set, repoId, left ? { ...next, state: why === null ? "queued" : "stuck", note: why ?? "" } : next);
        if (next.state !== "merged") return;
      }
    });

  const lookAt = (threadId: string) =>
    alone(
      threadId,
      Effect.gen(function* () {
        const set = yield* Pulls.get(threadId).pipe(withDb);
        if (set === null) return;
        const places = yield* placesOf(threadId);
        const busy = yield* running(threadId);
        const pulls = yield* Effect.forEach(set.pulls, (p) => refresh(p, places.find((x) => x.id === p.repoId), busy), { concurrency: 4 });
        // Changed in no pull request: the rest would merge without it.
        const more = set.together && !pulls.every(Pulls.isSettled) && !busy ? (yield* Effect.filter(places, (p) => outside(p, set, set), { concurrency: 4 }).pipe(Effect.orElseSucceed(() => []))).map((p) => p.name) : (set.more ?? []);
        const next = { ...set, pulls, more, asks: set.together && !set.agreed && needsOwner(pulls) };
        yield* store(threadId, set, next);
        if (!busy && !(yield* running(threadId)) && mayMerge(next)) yield* mergeAll(threadId, next, places);
      }),
    ).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`pull requests: could not look: ${Cause.pretty(cause)}`))));

  const look = Pulls.listOpen().pipe(
    withDb,
    Effect.flatMap((ids) => Effect.forEach(ids, lookAt, { concurrency: 2, discard: true })),
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log("pull requests: could not look (database)"))),
  );

  const merge: ThreadPullsShape["merge"] = (threadId) =>
    Effect.gen(function* () {
      yield* idle(threadId);
      yield* alone(
        threadId,
        Effect.gen(function* () {
          const set = yield* Pulls.get(threadId).pipe(withDb);
          if (set === null) return yield* Effect.fail(new NotFound({ what: "pull request", id: threadId }));
          yield* store(threadId, set, { ...set, agreed: true, asks: false, pulls: set.pulls.map((p) => (p.state === "stuck" ? { ...p, state: "checking", note: "" } : p)) });
        }),
      );
      yield* lookAt(threadId);
      return yield* deps.chat.threadView(threadId);
    });

  const pushed = (sha: string): Partial<StoredPull> => ({ ...shaped, sha, head: sha, pushedAt: deps.now() });

  const push: ThreadPullsShape["push"] = (threadId, repoId) =>
    alone(
      threadId,
      Effect.gen(function* () {
        yield* idle(threadId);
        const { set, place } = yield* withPlace(threadId, repoId);
        yield* put(threadId, set, repoId, pushed(yield* pushAll(place, set.title)));
        return yield* deps.chat.threadView(threadId);
      }),
    );

  const fix: ThreadPullsShape["fix"] = (threadId, repoId) =>
    alone(
      threadId,
      Effect.gen(function* () {
        yield* idle(threadId);
        const { set, pull, place } = yield* withPlace(threadId, repoId);
        if (pull.state !== "failed" && pull.state !== "conflict") return yield* Effect.fail(refused("changed", "There is nothing to fix any more"));
        let text: string;
        if (pull.state === "conflict") {
          const outcome = yield* deps.withGit(
            place.id,
            Effect.gen(function* () {
              // Begun before and not finished: the agent goes on with it.
              if ((yield* MergeFlow.inProgress(place.repo)) !== null) return "conflicts" as const;
              if (yield* uncommitted(place)) yield* commitWorktreeChanges(place.repo.dir, set.title).pipe(asRefused);
              return (yield* MergeFlow.mergeIn(place.repo, yield* Scm.fetchBase(place.repo, pull.branch, pull.base))).outcome;
            }),
          );
          if (outcome === "done") {
            yield* put(threadId, set, repoId, pushed(yield* pushAll(place, set.title)));
            return yield* deps.chat.threadView(threadId);
          }
          const files = (yield* Scm.readStatus(place.repo)).entries.filter((e) => e.kind === "unmerged").map((e) => e.path);
          text = pullFixMessage({ kind: "conflict", name: place.name, number: pull.number, base: pull.base, files });
        } else {
          const log = pull.run === null ? "" : yield* PrPage.checkLog(place.repo, pull.run.id, pull.run.job ?? undefined).pipe(Effect.map((r) => r.log), Effect.orElseSucceed(() => ""));
          text = pullFixMessage({ kind: "check", name: place.name, number: pull.number, check: pull.note, log });
        }
        yield* deps.chat.sendMessage(threadId, text, []).pipe(Effect.mapError((e) => (e._tag === "NotFound" ? e : refused("agent-running", "Wait until the thread is done"))));
        yield* put(threadId, set, repoId, { fixing: true });
        return yield* deps.chat.threadView(threadId);
      }),
    );

  const takeBack: ThreadPullsShape["takeBack"] = (threadId, repoId) =>
    alone(
      threadId,
      Effect.gen(function* () {
        const { set, pull, place } = yield* withPlace(threadId, repoId);
        if (pull.state !== "merged" || pull.back !== null) return yield* Effect.fail(refused("changed", "It is not merged"));
        const back = { ...(yield* PrPage.prRevert(place.repo, pull.number)), merged: false };
        // The others were to go with it: they merge now only if the owner says so.
        yield* put(threadId, set, repoId, { back, backAt: deps.now() }, { agreed: false });
        return yield* deps.chat.threadView(threadId);
      }),
    );

  /** The fix's turn is over: what it changed is pushed; a turn cut short pushes nothing. */
  const fixed = (threadId: string, completed: boolean) =>
    alone(
      threadId,
      Effect.gen(function* () {
        let set = yield* Pulls.get(threadId).pipe(withDb);
        if (set === null || !set.pulls.some((p) => p.fixing)) return;
        const places = yield* placesOf(threadId);
        for (const pull of set.pulls.filter((p) => p.fixing)) {
          const place = places.find((p) => p.id === pull.repoId);
          const change: Partial<StoredPull> =
            !completed || place === undefined
              ? { fixing: false }
              : yield* Effect.gen(function* () {
                  return (yield* changed(place, pull.sha)) || (yield* MergeFlow.inProgress(place.repo)) !== null ? pushed(yield* pushAll(place, `Fix ${set!.title}`)) : { fixing: false };
                }).pipe(Effect.catch((e) => deps.log(`pull requests: the fix was not pushed: ${e.reason}`).pipe(Effect.as({ fixing: false }))));
          set = yield* put(threadId, set, pull.repoId, change);
        }
      }),
    ).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`pull requests: the fix was not pushed: ${Cause.pretty(cause)}`))));

  return {
    plan: (threadId) => planOf(threadId).pipe(Effect.map(({ thread, together, repos }) => ({ title: thread.title, together, repos: repos.map((r) => ({ id: r.id, name: r.name })) }))),
    open,
    merge,
    fix,
    push,
    takeBack,
    look,
    start: Effect.gen(function* () {
      // Aftermath stopped in the middle of a fix: whether the agent was through is not known, so nothing is pushed.
      const left = yield* Pulls.listOpen().pipe(withDb, Effect.catchCause(() => Effect.succeed([])));
      yield* Effect.forEach(left, (id) => Effect.flatMap(running(id), (is) => (is ? Effect.void : fixed(id, false))), { discard: true });
      const completed = new Set<string>();
      yield* deps.chat.activity.pipe(
        Stream.runForEach((a) => {
          if (a.type === "turn-started") completed.delete(a.threadId);
          else if (a.type === "turn-ended" && a.outcome === "completed") completed.add(a.threadId);
          else if (a.type === "thread-idle") {
            const ok = completed.delete(a.threadId);
            return fixed(a.threadId, ok).pipe(Effect.andThen(Effect.suspend(() => (ok ? look : Effect.void))), Effect.forkDetach, Effect.asVoid);
          }
          return Effect.void;
        }),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* look.pipe(Effect.repeat(Schedule.spaced(deps.everyMs ?? LOOK_EVERY_MS)), Effect.forkScoped);
    }),
  };
};
