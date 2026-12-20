import { spawnSync } from "node:child_process";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import { applyBundle, captureWorktree } from "../git/move.js";
import { harnessGit } from "../git/worktree.js";
import { bwrapWorks } from "../sandbox/suite-sandbox.js";
import { findProject } from "../thread-move/target.js";
import { dropRunWorktree } from "./git.js";
import { makeRunnerHost, type RunnerHost } from "./host.js";
import { makeRunnerTurn, registerRunnerTools } from "./turn.js";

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
    hasAccount: () => p.accounts.defaultFor("claude").pipe(Effect.map((a) => a.status !== "needs-login")),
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
    removeWorktree: dropRunWorktree,
    runTurn: makeRunnerTurn({ chat: p.chat, accounts: p.accounts, sql: p.sql }),
  });
};
