import { spawnSync } from "node:child_process";
import { RunnerBranch } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import * as Settings from "../db/settings.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { applyBundle, captureWorktree, repoIdentity } from "../git/move.js";
import { harnessGit } from "../git/worktree.js";
import { bwrapWorks } from "../sandbox/suite-sandbox.js";
import { findProject } from "../thread-move/target.js";
import { dropRunWorktree } from "./git.js";
import type { LostRunStore } from "./adapter.js";
import { makeRunnerHost, type RunnerHost } from "./host.js";
import type { RunContext } from "./placement.js";
import { forgetRunnerWorktree, makeRunnerTurn, registerRunnerTools } from "./turn.js";

/*
 * Runner runs (AFT-630): this machine as a runner, with its real parts: its checkouts (found as a
 * thread move finds them: a root commit in common), its own default Claude account (one that needs
 * login refuses: credentials are never copied here), this platform's agent sandbox (on Linux,
 * bubblewrap must run), git through the harness, and turns through its own chat service.
 */

/** Card runs a runner takes at once from the Macs that own the cards. */
export const RUNNER_MAX_RUNS = 2;

export const makeRunnerHostLive = (p: {
  readonly dataDir: string;
  readonly chat: ChatServiceShape;
  readonly accounts: AccountServiceShape;
  readonly sql: SqlClient.SqlClient;
  readonly platform?: NodeJS.Platform;
}): RunnerHost => {
  const withSql = Effect.provideService(SqlClient.SqlClient, p.sql);
  let sandbox: boolean | null = null;
  registerRunnerTools(p.chat);
  return makeRunnerHost({
    dataDir: p.dataDir,
    findCheckout: (repo) =>
      findProject({ ...repo, rootCommits: [...repo.rootCommits] }).pipe(
        withSql,
        Effect.map(Option.map((m) => ({ root: m.path, projectId: m.id }))),
        Effect.orElseSucceed(() => Option.none()),
      ),
    hasAccount: (agent) => p.accounts.defaultFor(agent).pipe(Effect.map((a) => a.status !== "needs-login")),
    sandboxWorks: () => {
      if ((p.platform ?? process.platform) !== "linux") return true;
      sandbox ??= bwrapWorks((file, args) => spawnSync(file, [...args], { stdio: "ignore", timeout: 10_000 }));
      return sandbox;
    },
    maxRuns: () => RUNNER_MAX_RUNS,
    hasCommit: (root, sha) =>
      harnessGit(root).pipe(
        Effect.flatMap((git) => git.test(git.realRoot, ["cat-file", "-e", `${sha}^{commit}`])),
        Effect.map((r) => r.ok),
        Effect.orElseSucceed(() => false),
      ),
    apply: (a) => applyBundle({ root: a.root, slug: a.slug, baseSha: a.branch.baseSha, tipSha: a.branch.tipSha, wipSha: a.branch.wipSha, bundleFile: a.bundleFile }),
    capture: (c) => captureWorktree({ root: c.root, worktreePath: c.worktreePath, slug: c.slug, storedBaseSha: c.baseSha, staging: c.staging, moveId: c.runId }),
    removeWorktree: (root, applied) => dropRunWorktree(root, applied).pipe(Effect.andThen(forgetRunnerWorktree(applied.path, p.sql, p.chat))),
    runTurn: makeRunnerTurn({ chat: p.chat, accounts: p.accounts, sql: p.sql }),
  });
};

/** This Mac's side: what a card's run needs to go to a runner (its project, worktree and repository). */
export const runContextOf =
  (sql: SqlClient.SqlClient) =>
  (p: { readonly projectId: string; readonly cardId: string }): Effect.Effect<Option.Option<RunContext>> =>
    Effect.gen(function* () {
      const card = yield* Cards.get(p.cardId);
      const project = yield* Projects.get(p.projectId).pipe(Effect.option, Effect.map(Option.flatten));
      const worktree = yield* Worktrees.byCard(p.cardId);
      if (Option.isNone(card) || Option.isNone(project) || Option.isNone(worktree) || worktree.value.state !== "active") return Option.none();
      const repo = yield* repoIdentity(project.value.path).pipe(Effect.option);
      if (Option.isNone(repo)) return Option.none();
      return Option.some({
        projectRoot: project.value.path,
        projectName: project.value.name,
        cardKey: card.value.key,
        title: card.value.title,
        description: card.value.description,
        worktreeBranch: worktree.value.branch,
        baseSha: worktree.value.baseSha === "" ? null : worktree.value.baseSha,
        repo: repo.value,
      });
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed(() => Option.none()),
    );

const LOST_KEY = (cardId: string) => `runner.lost.${cardId}`;
const decodeLost = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: Schema.String,
    machineId: Schema.String,
    machineName: Schema.String,
    projectRoot: Schema.String,
    slug: Schema.String,
    worktreePath: Schema.String,
    sent: RunnerBranch,
    readOnly: Schema.Boolean,
    savedAt: Schema.Number,
  }),
);

/** This Mac's lost runner runs, by card, in the board's settings (they survive a restart). */
export const lostRunStore = (sql: SqlClient.SqlClient): LostRunStore => {
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  return {
    load: (cardId) =>
      Settings.get(LOST_KEY(cardId)).pipe(
        withSql,
        Effect.map((raw) => {
          if (Option.isNone(raw)) return null;
          try {
            return Option.getOrNull(decodeLost(JSON.parse(raw.value)));
          } catch {
            return null;
          }
        }),
        Effect.orElseSucceed(() => null),
      ),
    save: (cardId, run) => Settings.set(LOST_KEY(cardId), JSON.stringify(run)).pipe(withSql, Effect.ignore),
    clear: (cardId) => Settings.remove(LOST_KEY(cardId)).pipe(withSql, Effect.ignore),
  };
};

/** A line on the card's activity. */
export const cardNote = (sql: SqlClient.SqlClient) => (cardId: string, line: string) =>
  CardActivity.add(cardId, line).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.ignore);
