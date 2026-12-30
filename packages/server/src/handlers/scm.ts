import { lstat, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_TITLE_MAX,
  NotFound,
  SCM_DRAFT_DIFF_MAX,
  SCM_LOG_MAX,
  SCM_LOG_PAGE_MAX,
  SCM_UNDO_LIST,
  type ScmEntry,
  ScmRefused,
  ScmRpcs,
  type ScmStatus,
  type ScmTarget,
  type ScmUndoEntry,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import * as Cards from "../db/cards.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import * as Projects from "../db/projects.js";
import * as ScmUndo from "../db/scm-undo.js";
import * as Worktrees from "../db/worktrees.js";
import { projectGitDir, withGitDetail, workdirGitCheck } from "../git/project-git-dir.js";
import { layoutLanes } from "../git/scm/graph-lanes.js";
import * as MergeFlow from "../git/scm/merge-flow.js";
import * as Pr from "../git/scm/pr.js";
import * as PrPage from "../git/scm/pr-page.js";
import * as Scm from "../git/scm/scm-service.js";
import * as P8b from "../git/scm/scm-p8b.js";
import { worktreeList } from "../git/scm/worktree-list.js";
import { NO_MOVE_LOG, type RefMoveLog } from "../git/sync.js";
import { addBranchWorktree } from "../git/worktree.js";
import { BoardService, type BoardServiceShape } from "../kanban/board-service.js";
import { callerOf, KanbanEngine, type KanbanEngineShape } from "../kanban/engine.js";
import { currentActor, currentRemote } from "../remote/caller.js";
import { dbBoundary } from "./chat.js";

/*
 * Git panel (spec `2026-12-06-git-panel-design.md` §1, §5–§7): the Source Control panel's RPCs,
 * owner-only by `REMOTE_ACCESS`. A target is the project checkout or a card's worktree, resolved
 * and shape-checked (R9-8) on every call. Every write runs under the engine's `withGit(projectId)`
 * lock (the one a card start and the merge queue take); a card worktree refuses writes while a
 * run of the card is live. After a write the board's git line is re-read; after a content change
 * in a card worktree (commit, discard, undo) the card's review runs again.
 */

export const AGENT_RUNNING = "An agent is running on this card — stop it to edit";
const QUEUE_STATES = ["queued", "merging", "waiting"] as const;

type Resolved =
  | { readonly kind: "state"; readonly state: "no-git" | "missing" }
  | { readonly kind: "state"; readonly state: "unsafe-repo"; readonly detail: string }
  | {
      readonly kind: "ok";
      readonly repo: Scm.ScmRepo;
      /** The path the C2 fetch takes (the project root as stored). */
      readonly root: string;
      readonly card: Cards.CardRow | null;
    };

const exists = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );
const present = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

const targetKey = (t: ScmTarget): string => (t.kind === "project" ? "project" : t.cardId);

/** What the panel needs of the engine (a narrow view, so the handlers can be tested alone). */
export type ScmEngine = Pick<
  KanbanEngineShape,
  "withGit" | "liveRunOf" | "suiteRunningOf" | "refreshGit" | "changed" | "resume" | "move"
>;

/** Part 2 §S6: a one-shot draft (system, prompt) → text; fails with the owner's reason. */
export type ScmDrafter = (system: string, prompt: string) => Effect.Effect<string, string>;

/** P8b "Add to board": what the panel needs of the board (a card made from an issue). */
export type ScmBoard = Pick<BoardServiceShape, "create">;

export type ScmOptions = { readonly testAllowFileProtocol?: boolean; readonly drafter?: ScmDrafter; readonly board?: ScmBoard };

/** The fast, cheap model the ✨ draft asks (an alias the CLI resolves). */
export const DRAFT_MODEL = "haiku";

export const DRAFT_SYSTEM =
  "You write git commit messages. Reply with the commit message only: a subject line of at most 72 characters in the imperative mood, " +
  "then, only when it helps, a blank line and a short body wrapped at 72 columns that says why. No code fences, no quotes, no preamble.";

/** The ✨ draft's model call: the `claude` agent's `draftText` on its default account. */
const registryDrafter = Effect.gen(function* () {
  const registry = yield* AgentRegistry;
  const accounts = yield* AccountService;
  const drafter: ScmDrafter = (system, prompt) =>
    Effect.gen(function* () {
      const adapter = registry.get("claude");
      if (adapter.draftText === undefined) return yield* Effect.fail("This agent can't draft messages");
      const account = yield* accounts.defaultFor("claude");
      const context = yield* accounts.contextFor(account.id).pipe(Effect.mapError(() => "The default account is not usable"));
      return yield* adapter.draftText({ account: context, system, prompt, model: DRAFT_MODEL }).pipe(Effect.mapError((e) => e.message));
    });
  return drafter;
});

/**
 * Decisions §Git panel: an owner edit in a card worktree (a commit, a discard, an Editor save) has
 * the card reviewed again: a card in Review re-runs it; one in Test, or in Merge/Done not yet
 * merged, goes back to Review.
 */
export const reviewAgainAfterOwnerEdit = (engine: Pick<KanbanEngineShape, "resume" | "move">, cardId: string) =>
  Effect.gen(function* () {
    const card = yield* Cards.get(cardId);
    if (Option.isNone(card)) return;
    const [actor, remote] = yield* Effect.all([currentActor, currentRemote]);
    const caller = callerOf(actor, remote?.isOwner === true);
    const column = card.value.column;
    if (column === "review") {
      yield* engine.resume(card.value.id, caller, actor?.accountId).pipe(Effect.ignore);
    } else if (
      column === "test" ||
      ((column === "merge" || column === "done") && card.value.mergeState !== "merged" && card.value.mergeState !== "merging")
    ) {
      yield* engine
        .move({ cardId: card.value.id, toColumn: "review", toIndex: 0, confirmInterrupt: false, actor, actorIsOwner: remote?.isOwner === true })
        .pipe(Effect.ignore);
    }
  });

export const makeScmHandlers = (opts: ScmOptions = {}) =>
  ScmRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* KanbanEngine;
      const drafter = opts.drafter ?? (yield* registryDrafter);
      const board = opts.board ?? (yield* BoardService);
      return buildScmHandlers(sql, engine, { ...opts, drafter, board });
    }),
  );

/** P8b "Add to board": the card's title and prompt from a GitHub issue (capped to the card's limits). */
export const issueCard = (issue: { readonly number: number; readonly url: string; readonly title: string; readonly body: string }) => {
  const title = issue.title.trim() === "" ? `Issue #${issue.number}` : issue.title.trim();
  const head = `From GitHub issue #${issue.number}: ${issue.url}`;
  const room = CARD_DESCRIPTION_MAX_BYTES - Buffer.byteLength(head, "utf8") - 8;
  let body = issue.body.trim();
  while (Buffer.byteLength(body, "utf8") > room) body = body.slice(0, Math.floor(body.length * 0.9));
  return {
    title: title.length > CARD_TITLE_MAX ? `${title.slice(0, CARD_TITLE_MAX - 1)}…` : title,
    description: body === "" ? head : `${body}\n\n${head}`,
  };
};

/** A model's reply as a commit message: fences and quotes stripped, trimmed, capped. */
export const cleanDraft = (text: string): string => {
  let t = text.trim();
  const fenced = /^```[a-z]*\n([\s\S]*?)\n```$/i.exec(t);
  if (fenced !== null) t = (fenced[1] ?? "").trim();
  if (/^".*"$/s.test(t)) t = t.slice(1, -1).trim();
  return t.slice(0, 8_000);
};

export const buildScmHandlers = (sql: SqlClient.SqlClient, engine: ScmEngine, opts: ScmOptions = {}) => {
      const withSql = Effect.provideService(SqlClient.SqlClient, sql);
      const projectMoves: RefMoveLog = {
        record: (move) => GitRefMoves.record(move).pipe(withSql),
        discard: (id) => GitRefMoves.discard(id).pipe(withSql),
        last: (projectId) => GitRefMoves.last(projectId).pipe(withSql),
        lastOnRef: (projectId, ref) => GitRefMoves.lastOnRef(projectId, ref).pipe(withSql),
      };
      const testAllowFileProtocol = opts.testAllowFileProtocol === true;

      const resolve = (projectId: string, target: ScmTarget): Effect.Effect<Resolved, NotFound> =>
        Effect.gen(function* () {
          const project = yield* Projects.get(projectId).pipe(withSql);
          if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          let path: string;
          let card: Cards.CardRow | null = null;
          if (target.kind === "project") {
            path = project.value.path;
            if (!(yield* exists(path))) return { kind: "state", state: "missing" } as const;
            if (!(yield* present(join(path, ".git")))) return { kind: "state", state: "no-git" } as const;
            const gitDir = projectGitDir(path);
            if (!gitDir.ok) return { kind: "state", state: "unsafe-repo", detail: gitDir.detail } as const;
            // Empty/uninitialized `.git/` folder has no HEAD: report `no-git` without spawning git.
            if (!(yield* present(join(path, ".git", "HEAD")))) return { kind: "state", state: "no-git" } as const;
            const real = yield* Effect.promise(() => realpath(path).catch(() => path));
            return {
              kind: "ok",
              repo: { projectId, dir: real, isProject: true, testAllowFileProtocol },
              root: path,
              card,
            } as const;
          }
          const row = yield* Cards.get(target.cardId).pipe(withSql);
          if (Option.isNone(row) || row.value.projectId !== projectId) {
            return yield* Effect.fail(new NotFound({ what: "card", id: target.cardId }));
          }
          card = row.value;
          const worktree = yield* Worktrees.byCard(target.cardId).pipe(withSql);
          if (Option.isNone(worktree) || worktree.value.state !== "active") return { kind: "state", state: "missing" } as const;
          path = worktree.value.path;
          if (!(yield* exists(path))) return { kind: "state", state: "missing" } as const;
          const gitCheck = workdirGitCheck(path);
          if (!gitCheck.ok) return { kind: "state", state: "unsafe-repo", detail: gitCheck.detail } as const;
          const real = yield* Effect.promise(() => realpath(path).catch(() => path));
          return { kind: "ok", repo: { projectId, dir: real, isProject: false, testAllowFileProtocol }, root: path, card } as const;
        });

      const writeBlockOf = (r: Extract<Resolved, { kind: "ok" }>): string | null =>
        r.card !== null && (engine.liveRunOf(r.card.id) !== undefined || engine.suiteRunningOf(r.card.id)) ? AGENT_RUNNING : null;

      /** Resolves for a read; a non-ok target fails as the owner reads it. */
      const repoFor = (projectId: string, target: ScmTarget) =>
        resolve(projectId, target).pipe(
          Effect.flatMap((r) =>
            r.kind === "ok"
              ? Effect.succeed(r)
              : Effect.fail(
                  new ScmRefused({
                    reason: "no-git",
                    message: r.state === "missing" ? "The folder is gone" : r.state === "unsafe-repo" ? withGitDetail("This repository's .git is not in a shape the app trusts", r.detail) : "Not a git repository",
                  }),
                ),
          ),
        );

      /** Resolves for a write: refused while an agent runs on the card. */
      const writableFor = (projectId: string, target: ScmTarget) =>
        repoFor(projectId, target).pipe(
          Effect.flatMap((r) => {
            const block = writeBlockOf(r);
            return block === null ? Effect.succeed(r) : Effect.fail(new ScmRefused({ reason: "agent-running", message: block }));
          }),
        );

      const projectOnly = (target: ScmTarget, what: string) =>
        target.kind === "project"
          ? Effect.void
          : Effect.fail(new ScmRefused({ reason: "not-allowed", message: `${what} works on the project checkout; card branches are landed by the merge queue` }));

      /** Under the lock, with the agent check repeated inside it (a run may have started meanwhile). */
      const locked = <A, E>(r: Extract<Resolved, { kind: "ok" }>, effect: Effect.Effect<A, E>) =>
        engine.withGit(
          r.repo.projectId,
          Effect.suspend((): Effect.Effect<A, E | ScmRefused> => {
            const block = writeBlockOf(r);
            return block === null ? effect : Effect.fail(new ScmRefused({ reason: "agent-running", message: block }));
          }),
        );

      const after = (r: Extract<Resolved, { kind: "ok" }>, contentChanged: boolean) =>
        Effect.gen(function* () {
          if (r.repo.isProject) {
            yield* engine.refreshGit(r.repo.projectId);
            return;
          }
          yield* engine.changed(r.repo.projectId);
          if (!contentChanged || r.card === null) return;
          yield* reviewAgainAfterOwnerEdit(engine, r.card.id).pipe(withSql);
        }).pipe(
          Effect.catchCause(() => Effect.logWarning("git panel: refresh after a write failed")),
        );

      const undoLog = (projectId: string, target: ScmTarget): Scm.UndoLog => ({
        add: (kind, label, data) => ScmUndo.add({ projectId, target: targetKey(target), kind, label, data }).pipe(withSql),
        newestOpen: ScmUndo.newestOpen(projectId, targetKey(target)).pipe(withSql),
        markUndone: (id) => ScmUndo.markUndone(id).pipe(withSql),
      });

      const queuedMerges = (projectId: string) =>
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM cards
            WHERE project_id = ${projectId} AND merge_state IN ${sql.in([...QUEUE_STATES])}`;
          return rows[0]?.n ?? 0;
        }).pipe(Effect.orDie);

      return ScmRpcs.of({
        ScmGetStatus: ({ projectId, target }) =>
          Effect.gen(function* () {
            const r = yield* resolve(projectId, target);
            if (r.kind === "state") {
              return (r.state === "unsafe-repo" ? { state: r.state, detail: r.detail } : { state: r.state }) satisfies ScmStatus;
            }
            const [status, operation, author] = yield* Effect.all(
              [Scm.readStatus(r.repo), MergeFlow.inProgress(r.repo), Scm.scmReadValue(r.repo, ["config", "--get", "user.name"])],
              { concurrency: 3 },
            );
            return {
              ...(operation === null ? {} : { operation: operation.operation }),
              ...(author === "" ? {} : { author }),
              state: "ok",
              header: status.header,
              entries: status.entries,
              truncated: status.truncated,
              writeBlock: writeBlockOf(r),
              hooks: r.repo.isProject ? "owner" : "off",
              queuedMerges: r.repo.isProject ? yield* queuedMerges(projectId) : 0,
            } satisfies ScmStatus;
          }).pipe(dbBoundary("ScmGetStatus")),

        ScmTargets: ({ projectId }) =>
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly id: string; readonly title: string; readonly column: string }>`SELECT c.id, c.title, c.column_id AS "column"
              FROM cards c JOIN worktrees w ON w.card_id = c.id
              WHERE c.project_id = ${projectId} AND w.state = 'active' ORDER BY c.column_id, c.rank`;
            return rows.map((c) => ({
              cardId: c.id,
              title: c.title,
              column: c.column,
              running: engine.liveRunOf(c.id) !== undefined || engine.suiteRunningOf(c.id),
            }));
          }).pipe(Effect.orDie, dbBoundary("ScmTargets")),

        ScmFileDiff: ({ projectId, target, path, side }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, target);
            // Fast single-path status lookup avoids a full-repo working-tree scan on every click;
            // only fall back to full `readStatus` when a staged entry looks newly added (`x === "A"`),
            // since a path-filtered `git status -- <path>` cannot see the deleted source of a staged rename.
            let entry = yield* Scm.readEntryForPath(r.repo, path);
            if (side === "staged" && entry?.kind === "ordinary" && entry.x === "A") {
              const status = yield* Scm.readStatus(r.repo);
              entry = status.entries.find((e) => e.path === path);
            }
            return yield* Scm.fileDiffWithHash(r.repo, entry, path, side);
          }).pipe(dbBoundary("ScmFileDiff")),

        ScmApplySelection: ({ projectId, target, path, side, patchHash, action, selection }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              Effect.suspend(() => {
                // As a whole-file discard: only a discard that changed the file re-runs review.
                let changed = false;
                const req = { path, side, patchHash, action, selection };
                return locked(
                  r,
                  Effect.gen(function* () {
                    const status = yield* Scm.readStatus(r.repo);
                    yield* Scm.applySelection(r.repo, status.entries, req, (files) => {
                      changed = true;
                      return undoLog(projectId, target).add("discard", Scm.selectionLabel(req), JSON.stringify({ files })).pipe(Effect.asVoid);
                    });
                  }),
                ).pipe(Effect.ensuring(Effect.suspend(() => after(r, changed))));
              }),
            ),
            dbBoundary("ScmApplySelection"),
          ),

        ScmDraftMessage: ({ projectId, target }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, target);
            const staged = yield* Scm.stagedForDraft(r.repo, SCM_DRAFT_DIFF_MAX);
            const drafter = opts.drafter;
            if (drafter === undefined) return yield* Effect.fail(new ScmRefused({ reason: "model-error", message: "Drafting is not available" }));
            const prompt = `Write the commit message for this staged change.\n\n${staged.stat}\n\n${staged.patch}`;
            const text = yield* drafter(DRAFT_SYSTEM, prompt).pipe(
              Effect.mapError((why) => new ScmRefused({ reason: "model-error", message: `The draft failed: ${why}` })),
            );
            const message = cleanDraft(text);
            if (message === "") return yield* Effect.fail(new ScmRefused({ reason: "model-error", message: "The draft came back empty" }));
            return { message };
          }).pipe(dbBoundary("ScmDraftMessage")),

        // UI v3: one project's when `projectId` is given; everyone's with `author: "anyone"`.
        ScmPrList: ({ state, projectId, author }) =>
          Effect.gen(function* () {
            const all = yield* Projects.list({ includeRepos: true }).pipe(withSql);
            const projects = projectId === undefined ? all : all.filter((p) => p.id === projectId);
            if (projectId !== undefined && projects.length === 0) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
            const results = yield* Effect.forEach(
              projects,
              (project) =>
                Effect.gen(function* () {
                  const r = yield* resolve(project.id, { kind: "project" }).pipe(Effect.option);
                  // A project that is not a git checkout has no pull requests to list.
                  if (Option.isNone(r) || r.value.kind !== "ok") return null;
                  const worktrees = yield* Worktrees.listByProject(project.id).pipe(withSql);
                  const branches = new Set(worktrees.map((w) => w.branch));
                  const listed = yield* Pr.prList(r.value.repo, project, state, branches, author);
                  return { project, listed };
                }),
              { concurrency: 4 },
            );
            const items = results.flatMap((x) => (x !== null && "items" in x.listed ? x.listed.items : []));
            const unavailable = results.flatMap((x) =>
              x !== null && "hint" in x.listed ? [{ projectId: x.project.id, projectName: x.project.name, hint: x.listed.hint, ...(x.listed.connect === undefined ? {} : { connect: x.listed.connect }) }] : [],
            );
            return { items: [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), unavailable };
          }).pipe(dbBoundary("ScmPrList")),

        ScmPrView: ({ projectId, number }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            const worktrees = yield* Worktrees.listByProject(projectId).pipe(withSql);
            return yield* PrPage.prView(r.repo, number, new Set(worktrees.map((w) => w.branch)));
          }).pipe(dbBoundary("ScmPrView")),

        ScmPrFiles: ({ projectId, number }) =>
          repoFor(projectId, { kind: "project" }).pipe(Effect.flatMap((r) => PrPage.prFiles(r.repo, number)), dbBoundary("ScmPrFiles")),

        ScmPrMerge: ({ projectId, number, headSha, method, deleteBranch }) =>
          repoFor(projectId, { kind: "project" }).pipe(
            Effect.flatMap((r) => PrPage.prMerge(r.repo, { number, headSha, method, deleteBranch })),
            dbBoundary("ScmPrMerge"),
          ),

        ScmPrCheckLog: ({ projectId, runId, jobId }) =>
          repoFor(projectId, { kind: "project" }).pipe(Effect.flatMap((r) => PrPage.checkLog(r.repo, runId, jobId)), dbBoundary("ScmPrCheckLog")),

        ScmPrRerun: ({ projectId, runIds }) =>
          repoFor(projectId, { kind: "project" }).pipe(Effect.flatMap((r) => PrPage.rerun(r.repo, runIds)), dbBoundary("ScmPrRerun")),

        ScmPrStart: ({ projectId, head, base }) =>
          repoFor(projectId, { kind: "project" }).pipe(
            Effect.flatMap((r) => PrPage.prStart(r.repo, { ...(head === undefined ? {} : { head }), ...(base === undefined ? {} : { base }) })),
            dbBoundary("ScmPrStart"),
          ),

        ScmPrDraftText: ({ projectId, head, base }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            const prompt = yield* PrPage.prDraftPrompt(r.repo, head, base);
            const drafter = opts.drafter;
            if (drafter === undefined) return yield* Effect.fail(new ScmRefused({ reason: "model-error", message: "Drafting is not available" }));
            const text = yield* drafter(PrPage.PR_DRAFT_SYSTEM, prompt).pipe(
              Effect.mapError((why) => new ScmRefused({ reason: "model-error", message: `The draft failed: ${why}` })),
            );
            const draft = PrPage.splitPrDraft(cleanDraft(text));
            if (draft.title === "") return yield* Effect.fail(new ScmRefused({ reason: "model-error", message: "The draft came back empty" }));
            return draft;
          }).pipe(dbBoundary("ScmPrDraftText")),

        // "Push and open": the branch's sha is read under the lock and pushed by it, never forced.
        ScmPrCreate: ({ projectId, head, base, title, body, reviewers, draft }) =>
          Effect.gen(function* () {
            const r = yield* writableFor(projectId, { kind: "project" });
            yield* PrPage.checkNewPr({ title, reviewers }, (yield* Pr.forgeOf(r.repo)) !== null);
            const target = yield* locked(r, PrPage.headOf(r.repo, head, base));
            yield* Scm.push(r.repo, target).pipe(Effect.ensuring(after(r, false)));
            return yield* PrPage.prCreate(r.repo, { head, base, title, body, reviewers, draft });
          }).pipe(dbBoundary("ScmPrCreate")),

        // UI v3 Issues: as `ScmPrList`, everyone's issues; one project's when `projectId` is given.
        ScmIssueList: ({ state, projectId, filter }) =>
          Effect.gen(function* () {
            const all = yield* Projects.list({ includeRepos: true }).pipe(withSql);
            const projects = projectId === undefined ? all : all.filter((p) => p.id === projectId);
            if (projectId !== undefined && projects.length === 0) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
            const results = yield* Effect.forEach(
              projects,
              (project) =>
                Effect.gen(function* () {
                  const r = yield* resolve(project.id, { kind: "project" }).pipe(Effect.option);
                  // A project that is not a git checkout has no issues to list.
                  if (Option.isNone(r) || r.value.kind !== "ok") return null;
                  const listed = yield* Pr.issueList(r.value.repo, project, state, filter);
                  if (!("items" in listed)) return { project, listed };
                  // P8b "On the board": the cards made from these issues.
                  const cards = yield* Cards.byLinks(project.id, listed.items.map((i) => i.url).filter((u) => u !== "")).pipe(withSql);
                  const items = listed.items.map((i) => {
                    const cardId = cards.get(i.url);
                    return cardId === undefined ? i : { ...i, cardId };
                  });
                  return { project, listed: { items } };
                }),
              { concurrency: 4 },
            );
            const items = results.flatMap((x) => (x !== null && "items" in x.listed ? x.listed.items : []));
            const unavailable = results.flatMap((x) =>
              x !== null && "hint" in x.listed ? [{ projectId: x.project.id, projectName: x.project.name, hint: x.listed.hint, ...(x.listed.connect === undefined ? {} : { connect: x.listed.connect }) }] : [],
            );
            return { items: [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), unavailable };
          }).pipe(dbBoundary("ScmIssueList")),

        // UI v3 Worktrees: the project repository's git worktrees, linked to their cards and chats.
        ScmWorktreeList: ({ projectId, dirty }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            const rows = yield* Worktrees.listNotRemoved(projectId).pipe(withSql);
            return yield* worktreeList(r.repo, rows, { dirty: dirty === true });
          }).pipe(dbBoundary("ScmWorktreeList")),

        // P8b Branches: local and remote, with ahead/behind and the tip commit.
        ScmBranchDetails: ({ projectId }) =>
          repoFor(projectId, { kind: "project" }).pipe(Effect.flatMap((r) => P8b.branchDetails(r.repo)), dbBoundary("ScmBranchDetails")),

        // P8b Worktrees: disk sizes, lazily (the page asks once the list is shown) and cached.
        ScmWorktreeSizes: ({ projectId, refresh }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            const rows = yield* Worktrees.listNotRemoved(projectId).pipe(withSql);
            const listed = yield* worktreeList(r.repo, rows, { dirty: false });
            return yield* P8b.worktreeSizes(listed, { refresh: refresh === true });
          }).pipe(dbBoundary("ScmWorktreeSizes")),

        // P8b "Prune idle": only worktrees still idle under the lock; git refuses any with changes.
        ScmWorktreePrune: ({ projectId, paths }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            return yield* engine.withGit(
              projectId,
              Effect.gen(function* () {
                const rows = yield* Worktrees.listNotRemoved(projectId).pipe(withSql);
                const now = Date.now();
                const listed = yield* worktreeList(r.repo, rows, { dirty: true, now });
                return yield* P8b.pruneWorktrees(r.repo, listed, paths, now);
              }),
            );
          }).pipe(Effect.tap(() => engine.refreshGit(projectId).pipe(Effect.ignore)), dbBoundary("ScmWorktreePrune")),

        // P8b "New worktree": the owner's branch checked out in the app's worktrees folder.
        ScmWorktreeAdd: ({ projectId, branch }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, { kind: "project" });
            if (branch.startsWith("aftermath/")) {
              return yield* Effect.fail(new ScmRefused({ reason: "not-allowed", message: "Card branches belong to their cards" }));
            }
            return yield* engine.withGit(
              projectId,
              addBranchWorktree(r.root, branch).pipe(
                Effect.mapError(
                  (e) =>
                    new ScmRefused({
                      reason: "not-allowed",
                      message:
                        e.reason === "branch-checked-out"
                          ? `${branch} is already checked out in a worktree`
                          : e.reason === "branch-missing"
                            ? `There is no local branch ${branch}`
                            : e.reason === "unsafe-input"
                              ? "That is not a branch a worktree can be made from"
                              : e.reason === "unsupported"
                                ? "This repository's files can't be checked out safely here; make the worktree in a terminal"
                                : "git could not make the worktree",
                    }),
                ),
              ),
            );
          }).pipe(dbBoundary("ScmWorktreeAdd")),

        // P8b "Add to board": a Backlog card from the issue, or the one already made from it.
        ScmIssueAddToBoard: ({ projectId, number }) =>
          Effect.gen(function* () {
            const board = opts.board;
            if (board === undefined) return yield* Effect.fail(new ScmRefused({ reason: "not-allowed", message: "The board is not available" }));
            const r = yield* repoFor(projectId, { kind: "project" });
            const issue = yield* Pr.issueView(r.repo, number);
            const made = (yield* Cards.byLinks(projectId, [issue.url]).pipe(withSql)).get(issue.url);
            if (made !== undefined) return { cardId: made, created: false };
            const card = yield* board
              .create({ projectId, column: "backlog", ...issueCard(issue), link: issue.url })
              .pipe(Effect.mapError((e) => new ScmRefused({ reason: "not-allowed", message: `The card could not be made (${e._tag})` })));
            return { cardId: card.id, created: true };
          }).pipe(dbBoundary("ScmIssueAddToBoard")),

        // P8b History: a commit reverted on the target's branch, undoable as a commit.
        ScmRevert: ({ projectId, target, sha }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              locked(
                r,
                Effect.gen(function* () {
                  const status = yield* Scm.readStatus(r.repo);
                  const { rec, label } = yield* P8b.revertCommit(r.repo, sha, status.entries);
                  yield* undoLog(projectId, target).add("commit", label, JSON.stringify(rec));
                  return { sha: rec.sha };
                }),
              ).pipe(Effect.tap(() => after(r, true))),
            ),
            dbBoundary("ScmRevert"),
          ),

        ScmLog: ({ projectId, target, skip, limit, ref }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, target);
            const page = Math.min(Math.max(limit, 1), SCM_LOG_PAGE_MAX);
            const want = Math.min(skip + page + 1, SCM_LOG_MAX);
            if (skip >= SCM_LOG_MAX) return { commits: [], hasMore: false };
            const [entries, remotes, unpushed] = yield* Effect.all(
              [Scm.logEntries(r.repo, want, ref), Scm.remoteNames(r.repo), Scm.unpushedShas(r.repo, SCM_LOG_MAX)],
              { concurrency: 3 },
            );
            // Lanes from the first commit, so this page joins the ones above it.
            const lanes = layoutLanes(entries);
            const commits = entries.slice(skip, skip + page).map((e, i) => {
              const row = lanes[skip + i];
              return {
                ...e,
                lane: row?.lane ?? 0,
                color: row?.color ?? 0,
                top: row?.top ?? [],
                bottom: row?.bottom ?? [],
                width: row?.width ?? 1,
                ...(unpushed.has(e.sha) ? { unpushed: true } : {}),
              };
            });
            return { commits, hasMore: entries.length > skip + page, remotes };
          }).pipe(dbBoundary("ScmLog")),

        ScmCommitDetail: ({ projectId, target, sha }) =>
          repoFor(projectId, target).pipe(Effect.flatMap((r) => Scm.commitDetail(r.repo, sha)), dbBoundary("ScmCommitDetail")),

        ScmConflicts: ({ projectId, target }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, target);
            const status = yield* Scm.readStatus(r.repo);
            return yield* MergeFlow.conflictScreen(r.repo, status.entries);
          }).pipe(dbBoundary("ScmConflicts")),

        ScmConflictFile: ({ projectId, target, path }) =>
          Effect.gen(function* () {
            const r = yield* repoFor(projectId, target);
            const status = yield* Scm.readStatus(r.repo);
            return yield* Scm.conflictSides(r.repo, status.entries, path);
          }).pipe(dbBoundary("ScmConflictFile")),

        ScmResolve: ({ projectId, target, path, resolution }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              Effect.suspend(() => {
                let changed = false;
                return locked(
                  r,
                  Effect.gen(function* () {
                    const status = yield* Scm.readStatus(r.repo);
                    yield* Scm.resolveConflict(r.repo, status.entries, path, resolution, (files) => {
                      changed = true;
                      return undoLog(projectId, target).add("discard", Scm.resolutionLabel(path, resolution), JSON.stringify({ files })).pipe(Effect.asVoid);
                    });
                  }),
                ).pipe(Effect.ensuring(Effect.suspend(() => after(r, changed))));
              }),
            ),
            dbBoundary("ScmResolve"),
          ),

        ScmStage: ({ projectId, target, paths }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) => locked(r, Scm.stage(r.repo, paths)).pipe(Effect.tap(() => after(r, false)))),
            dbBoundary("ScmStage"),
          ),

        ScmUnstage: ({ projectId, target, paths }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              locked(
                r,
                Effect.gen(function* () {
                  const status = yield* Scm.readStatus(r.repo);
                  yield* Scm.unstage(r.repo, paths, status.header.oid === null);
                }),
              ).pipe(Effect.tap(() => after(r, false))),
            ),
            dbBoundary("ScmUnstage"),
          ),

        ScmDiscard: ({ projectId, target, paths }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              Effect.suspend(() => {
                // Whether any file really changed (the discard records them, also when it fails
                // part-way): only then is a card's content changed and its review re-run. A refusal
                // before any change (stale panel, staged-only, bad path, agent running) is a no-op.
                let changed = false;
                return locked(
                  r,
                  Effect.gen(function* () {
                    const status = yield* Scm.readStatus(r.repo);
                    yield* Scm.discard(r.repo, paths, status.entries, (files) => {
                      changed = true;
                      return undoLog(projectId, target).add("discard", Scm.discardLabel(files), JSON.stringify({ files })).pipe(Effect.asVoid);
                    });
                  }),
                ).pipe(Effect.ensuring(Effect.suspend(() => after(r, changed))));
              }),
            ),
            dbBoundary("ScmDiscard"),
          ),

        ScmCommit: ({ projectId, target, message, amend }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              locked(
                r,
                Effect.gen(function* () {
                  const status = yield* Scm.readStatus(r.repo);
                  const staged = status.entries.filter((e: ScmEntry) => e.kind !== "untracked" && e.kind !== "unmerged" && e.x !== ".").length;
                  if (amend === true) {
                    const { subject, ...rec } = yield* Scm.amend(r.repo, message, staged);
                    yield* undoLog(projectId, target).add("commit", Scm.amendLabel(subject, rec.ref), JSON.stringify(rec));
                    return { sha: rec.sha };
                  }
                  const rec = yield* Scm.commit(r.repo, message, staged);
                  yield* undoLog(projectId, target).add("commit", Scm.commitLabel(message, rec.ref), JSON.stringify(rec));
                  return { sha: rec.sha };
                }),
              ).pipe(Effect.tap(() => after(r, true))),
            ),
            dbBoundary("ScmCommit"),
          ),

        ScmUndoList: ({ projectId, target }) =>
          resolve(projectId, target).pipe(
            Effect.andThen(ScmUndo.list(projectId, targetKey(target), SCM_UNDO_LIST).pipe(withSql)),
            Effect.map((rows) =>
              rows.map((row): ScmUndoEntry => ({ id: row.id, kind: row.kind, label: row.label, at: row.at, undone: row.undoneAt !== null })),
            ),
            dbBoundary("ScmUndoList"),
          ),

        ScmUndo: ({ projectId, target, id }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              locked(
                r,
                Effect.gen(function* () {
                  const log = undoLog(projectId, target);
                  const newest = yield* log.newestOpen;
                  if (newest === null || newest.id !== id) {
                    return yield* Effect.fail(new ScmRefused({ reason: "changed", message: "Only the newest change can be undone" }));
                  }
                  const data = yield* Effect.try({
                    try: () => JSON.parse(newest.data) as unknown,
                    catch: () => new ScmRefused({ reason: "not-allowed", message: "The undo record is not valid" }),
                  });
                  if (newest.kind === "commit") {
                    yield* Scm.undoCommit(r.repo, data as Scm.CommitRecord, r.repo.isProject ? projectMoves : NO_MOVE_LOG);
                  } else {
                    const files = (data as { files?: ReadonlyArray<Scm.DiscardedFile> }).files ?? [];
                    yield* Scm.undoDiscard(r.repo, files);
                  }
                  yield* log.markUndone(id);
                }),
              ).pipe(Effect.tap(() => after(r, true))),
            ),
            dbBoundary("ScmUndo"),
          ),

        ScmBranches: ({ projectId }) =>
          repoFor(projectId, { kind: "project" }).pipe(Effect.flatMap((r) => Scm.branches(r.repo)), dbBoundary("ScmBranches")),

        ScmSwitchBranch: ({ projectId, branch, create }) =>
          writableFor(projectId, { kind: "project" }).pipe(
            Effect.flatMap((r) => locked(r, Scm.switchBranch(r.repo, branch, create)).pipe(Effect.tap(() => after(r, false)))),
            dbBoundary("ScmSwitchBranch"),
          ),

        ScmPush: ({ projectId, target }) =>
          projectOnly(target, "Push").pipe(
            Effect.andThen(writableFor(projectId, target)),
            Effect.flatMap((r) =>
              // The sha is read under the lock; the network push runs outside it, pinned to that sha.
              locked(r, Scm.pushTarget(r.repo)).pipe(
                Effect.flatMap((t) => Scm.push(r.repo, t)),
                Effect.tap(() => after(r, false)),
              ),
            ),
            dbBoundary("ScmPush"),
          ),

        ScmPull: ({ projectId, target }) =>
          projectOnly(target, "Pull").pipe(
            Effect.andThen(writableFor(projectId, target)),
            Effect.flatMap((r) =>
              Scm.fetch(r.repo, r.root).pipe(
                Effect.andThen(Scm.pullPlan(r.repo)),
                Effect.flatMap((plan) =>
                  plan.kind === "up-to-date"
                    ? Effect.succeed({ message: "Already up to date" })
                    : locked(r, Scm.pullMove(r.repo, plan, projectMoves)),
                ),
                Effect.ensuring(after(r, false)),
              ),
            ),
            dbBoundary("ScmPull"),
          ),

        // "Pull and push": the fetch and the push run outside the lock, the rebase inside it. Pushes only
        // what the finished rebase left, by its sha; a stop at conflicts returns before the push.
        ScmPullRebase: ({ projectId, target, push }) =>
          projectOnly(target, "Pull").pipe(
            Effect.andThen(writableFor(projectId, target)),
            Effect.flatMap((r) =>
              Effect.gen(function* () {
                yield* Scm.fetch(r.repo, r.root);
                const pulled = yield* locked(r, MergeFlow.rebaseOnUpstream(r.repo));
                if (pulled.outcome === "conflicts" || !push) return pulled;
                const pushed = yield* Scm.push(r.repo, yield* locked(r, Scm.pushTarget(r.repo)));
                return { outcome: "done" as const, message: `${pulled.message}. ${pushed.message}` };
              }).pipe(Effect.ensuring(after(r, true))),
            ),
            dbBoundary("ScmPullRebase"),
          ),

        ScmFinishMerge: ({ projectId, target }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) =>
              locked(r, Scm.readStatus(r.repo).pipe(Effect.flatMap((status) => MergeFlow.finish(r.repo, status.entries)))).pipe(Effect.ensuring(after(r, true))),
            ),
            dbBoundary("ScmFinishMerge"),
          ),

        ScmCancelMerge: ({ projectId, target }) =>
          writableFor(projectId, target).pipe(
            Effect.flatMap((r) => locked(r, MergeFlow.cancel(r.repo)).pipe(Effect.ensuring(after(r, true)))),
            dbBoundary("ScmCancelMerge"),
          ),

        ScmFetch: ({ projectId, target }) =>
          projectOnly(target, "Fetch").pipe(
            Effect.andThen(repoFor(projectId, target)),
            Effect.flatMap((r) => Scm.fetch(r.repo, r.root).pipe(Effect.ensuring(after(r, false)))),
            dbBoundary("ScmFetch"),
          ),
      });
};
