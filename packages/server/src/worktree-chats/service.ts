import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type AccountInvalid,
  type AccountNotFound,
  type AgentId,
  CHAT_SLUG_PREFIX,
  type InvalidTitle,
  isGeneralProject,
  NotFound,
  type PermissionMode,
  SLUG_MAX,
  type Thread,
  type Timing,
  WorktreeError,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { resolveAccountFor } from "../accounts/resolve.js";
import { ChatService, validTitle } from "../chat/chat-service.js";
import { makeTimingRing } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import type { WorktreeRow } from "../db/worktrees.js";
import { requireProjectGitDir } from "../git/project-git-dir.js";
import { createWorktree, deleteCardBranch, ensureExcluded, pickSlug, removeWorktree, repoFacts } from "../git/worktree.js";
import { KanbanEngine } from "../kanban/engine.js";
import { slugify } from "../kanban/slug.js";

/*
 * Worktree chats (phase 10 T12, rulings 11.6.19–11.6.21): a free chat whose first send makes its
 * own worktree with phase 6's engine and nothing else (the same `requireProjectGitDir` /
 * `repoFacts` / `ensureExcluded` / `pickSlug` / `createWorktree` calls, slug `chat-<slug>`,
 * branch `aftermath/<slug>`, folder `cardWorktreePath(root, slug)`, outside the project since AFT-584), under the board
 * engine's project lock and git lock (so a card start and a chat create never race for a slug).
 * The worktree is made before the thread; the thread's insert binds it in one transaction; a
 * failed insert rolls the fresh worktree and its branch back. A root chat never reaches this
 * service. Logs carry reason tags only: never a title, a slug, a branch or a path.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const EDGE_DASHES = /^-+|-+$/g;
const GIT_DIR_NAME = ".git";

/** Whether anything (even a dangling symlink) is at `path`. */
const pathExists = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

/** `chat-<slugify(title)>`, the whole base cut to `SLUG_MAX` (collision suffixes as cards). */
const chatSlugBase = (title: string): string =>
  `${CHAT_SLUG_PREFIX}${slugify(title)}`.slice(0, SLUG_MAX).replace(EDGE_DASHES, "");

export interface CreateWorktreeChat {
  /** The remote account that starts it; absent: the owner. */
  readonly startedBy?: string | undefined;
  readonly projectId: string;
  readonly agent: AgentId;
  readonly model: string;
  /** AFT-642: the effort its turns run with; absent: the model's default. */
  readonly effort?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly title: string;
  readonly accountId?: string | undefined;
}

export interface WorktreeChatServiceShape {
  /**
   * The title and the account are checked exactly as `CreateThread` checks them, before any git
   * call; then the worktree, then the thread bound to it. Nothing is left on a typed failure.
   */
  readonly create: (
    p: CreateWorktreeChat,
  ) => Effect.Effect<Thread, NotFound | InvalidTitle | AccountNotFound | AccountInvalid | WorktreeError>;
  /** Diagnostics: creates that made a worktree chat, rollbacks run, and each create's time. */
  readonly stats: () => { readonly creates: number; readonly rollbacks: number; readonly createMs: Timing };
}

export class WorktreeChatService extends Context.Service<WorktreeChatService, WorktreeChatServiceShape>()(
  "aftermath/WorktreeChatService",
) {}

export const worktreeChatServiceLayer = Layer.effect(
  WorktreeChatService,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const engine = yield* KanbanEngine;
    const chat = yield* ChatService;
    const accounts = yield* AccountService;

    let creates = 0;
    let rollbacks = 0;
    const createTiming = makeTimingRing();

    /**
     * The worktree, under the project's git lock (held inside the project lock by the caller):
     * the row is written `creating` right before git's add (a quit mid-checkout leaves a
     * record the boot reconcile settles), `active` once the add finished. An interrupted add
     * leaves the row `stale` (a listed orphan, since no thread holds it); a failed one leaves
     * nothing (the git layer rolled its own folder and branch back).
     */
    const makeWorktree = (projectId: string, root: string, title: string) =>
      engine.withGit(
        projectId,
        Effect.gen(function* () {
          // No `.git` at all: not a repository (§11.8's own copy), before the shape check.
          if (!(yield* pathExists(join(root, GIT_DIR_NAME)))) {
            return yield* Effect.fail(new WorktreeError({ reason: "not-git" }));
          }
          // R9-8: a `.git` file or a `commondir` redirect never reaches git (`unsafe-repo`).
          yield* requireProjectGitDir(root);
          const facts = yield* repoFacts(root);
          if (facts.headSha === null) return yield* Effect.fail(new WorktreeError({ reason: "no-commits" }));
          const headSha = facts.headSha;
          // Every card slug and every path a row holds (live chats included) is taken.
          const cards = yield* Cards.listByProject(projectId).pipe(withDb);
          const taken = new Set(cards.flatMap((c) => (c.slug === null ? [] : [c.slug])));
          for (const held of yield* Worktrees.heldPaths(projectId).pipe(withDb)) taken.add(basename(held));
          yield* ensureExcluded(facts.commonDir);
          const slug = yield* pickSlug(root, chatSlugBase(title), taken);
          const id = randomUUID();
          let recorded = false;
          const record = (slot: { readonly path: string; readonly branch: string }) =>
            Effect.gen(function* () {
              // A row that took the path after the pick: a typed refusal, never a UNIQUE defect.
              const held = yield* Worktrees.stateAtPath(slot.path).pipe(withDb);
              if (Option.isSome(held) && held.value !== "removed" && held.value !== "stale") {
                return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
              }
              yield* Worktrees.insert({
                id,
                projectId,
                cardId: null,
                threadId: null,
                path: slot.path,
                branch: slot.branch,
                baseRef: facts.headRef,
                baseSha: headSha,
                baseDirty: facts.dirty,
                state: "creating",
                origin: "chat",
              }).pipe(withDb);
              recorded = true;
            });
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(createWorktree(root, slug, headSha, record)));
              if (Exit.isSuccess(exit)) {
                yield* Worktrees.setState(id, "creating", "active").pipe(withDb);
                return yield* Effect.fromOption(yield* Worktrees.get(id).pipe(withDb)).pipe(Effect.orDie);
              }
              if (recorded) {
                if (Cause.hasInterruptsOnly(exit.cause)) yield* Worktrees.setState(id, "creating", "stale").pipe(withDb);
                else yield* Worktrees.deleteCreating(id).pipe(withDb);
              }
              return yield* Effect.failCause(exit.cause);
            }),
          );
        }),
      );

    /**
     * A thread insert failed after the worktree was made: `git worktree remove` (never `--force`:
     * the tree is fresh, so a refusal means something wrote there) and the branch's merged-only
     * `-d` (it still points at the commit it was made from). Marked `removing` first, as a normal
     * removal is (a quit mid-rollback is settled by the boot reconcile). A refusal puts the row
     * back to `active`, an error leaves it `removal-failed`: either way a listed `chat` orphan
     * (no thread), never a silent one. A row the insert already bound (an interrupt or defect
     * after its transaction committed) belongs to its thread now and is never touched.
     */
    const rollback = (root: string, w: WorktreeRow) =>
      Effect.gen(function* () {
        const current = yield* Worktrees.get(w.id).pipe(withDb);
        if (Option.isNone(current) || current.value.threadId !== null) {
          yield* log("worktree chat rollback skipped:bound");
          return;
        }
        if (!(yield* Worktrees.setState(w.id, "active", "removing").pipe(withDb))) {
          yield* log("worktree chat rollback skipped:state");
          return;
        }
        rollbacks += 1;
        const outcome = yield* removeWorktree(root, w.path, w.branch, { force: false, deleteBranch: false }).pipe(
          Effect.map((r) => (r.removed ? ("removed" as const) : ("refused" as const))),
          Effect.catch(() => Effect.succeed("error" as const)),
        );
        if (outcome !== "removed") {
          yield* Worktrees.setState(w.id, "removing", outcome === "refused" ? "active" : "removal-failed").pipe(withDb);
          yield* log(`worktree chat rollback failed:${outcome}`);
          return;
        }
        yield* Worktrees.setState(w.id, "removing", "removed").pipe(withDb);
        const kept = yield* deleteCardBranch(root, w.branch).pipe(Effect.catch(() => Effect.succeed("error" as const)));
        yield* log(kept === null ? "worktree chat rolled-back" : `worktree chat rolled-back:branch-${kept}`);
      }).pipe(Effect.catchCause(() => log("worktree chat rollback failed:internal")), Effect.uninterruptible);

    const create: WorktreeChatServiceShape["create"] = (p) =>
      Effect.gen(function* () {
        const started = performance.now();
        // `CreateThread`'s own checks first, before any git call: title, project, model, account.
        const title = yield* validTitle(p.title);
        const project = yield* Projects.get(p.projectId).pipe(withDb);
        if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: p.projectId }));
        if (isGeneralProject(project.value)) return yield* Effect.fail(new WorktreeError({ reason: "not-git" }));
        const offered = chat
          .getAgents()
          .find((a) => a.id === p.agent)
          ?.models.some((m) => m.id === p.model);
        if (offered !== true) return yield* Effect.fail(new NotFound({ what: "model", id: p.model }));
        const accountId = yield* resolveAccountFor(accounts, p.agent, p.accountId);
        const root = project.value.path;
        const thread = yield* engine.withProject(
          p.projectId,
          Effect.gen(function* () {
            const w = yield* makeWorktree(p.projectId, root, title);
            // Still under the project lock: an orphan removal can never take the fresh row
            // between its `active` and the bind (it re-checks under this lock).
            return yield* chat
              .createThreadInternal({
                projectId: p.projectId,
                agent: p.agent,
                model: p.model,
                ...(p.effort === undefined ? {} : { effort: p.effort }),
                permissionMode: p.permissionMode,
                title,
                accountId,
                bindWorktreeId: w.id,
                // The owner opened it: Settings › Sandbox's choice, like any chat they open.
                ownerChat: true,
                ...(p.startedBy === undefined ? {} : { startedBy: p.startedBy }),
              })
              .pipe(Effect.onError(() => rollback(root, w)));
          }),
        );
        creates += 1;
        createTiming.record(performance.now() - started);
        yield* log("worktree chat created");
        return thread;
      }).pipe(
        Effect.tapError((e) =>
          e._tag === "WorktreeError" ? log(`worktree chat failed:${e.reason}`) : Effect.void,
        ),
      );

    return WorktreeChatService.of({
      create,
      stats: () => ({ creates, rollbacks, createMs: createTiming.timing() }),
    });
  }),
);
