import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";

/*
 * Harness 2026-12-14 (cards 019998a8, 324a5b2d): a card whose fix reached main through another
 * card. Moved into Code Review, its branch has no net diff against main: the review run never
 * starts a turn (none could approve it), and the card closes as already on main in Done, naming
 * the main commit its progress note named, with no review-error and no merge state.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Every chat call fails loudly: no review turn may start here. */
const stub = <T>(): T =>
  new Proxy(
    {},
    {
      get: (_t, key) =>
        key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.die(new Error(`chat used: ${String(key)}`)),
    },
  ) as T;
const quiet = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void) }) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, quiet<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, quiet<ThreadHub["Service"]>()),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

gitTest("a card in Code Review whose fix is already on main closes as already on main, with no review", { timeout: 60_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "already-on-main-")));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo = join(proj, ".aftermath", "worktrees", "t");
  // The card's own fix…
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
  git(repo, "commit", "-qam", "fix a");
  // …and the same fix landing on main through another card (another commit).
  writeFileSync(join(proj, "app.ts"), "export const a = 2;\n");
  git(proj, "commit", "-qam", "other card: fix a");
  const mainFix = git(proj, "rev-parse", "HEAD");

  const db = dbLayer(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "fix a",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Threads.insert({ id: "thread-1", projectId: project.id, title: "fix a", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.setThread("card-1", "thread-1");
      // Its implement run already ran (a move into Review starts a review only for a card that ran).
      yield* CardRuns.insert({
        id: "run-impl",
        cardId: "card-1",
        kind: "first",
        state: "completed",
        fromColumn: "todo",
        fromRank: "a0",
        titleSnapshot: "fix a",
        descriptionSnapshot: "",
        contentRev: 1,
      });
      yield* Cards.setProgress("card-1", `The fix is already on main as ${mainFix.slice(0, 10)} (Tests tab card).`);
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo,
        branch: "aftermath/t",
        baseRef: "main",
        baseSha,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: true }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      yield* engine.move({ cardId: "card-1", toColumn: "review", toIndex: 0, confirmInterrupt: false });
      // The undo window (5 s), then the run's start.
      let card = Option.getOrNull(yield* Cards.get("card-1"));
      for (let i = 0; i < 400 && card?.column !== "done"; i++) {
        yield* Effect.sleep(50);
        card = Option.getOrNull(yield* Cards.get("card-1"));
      }
      expect(card?.column).toBe("done");
      expect(card?.attention).toBeNull();
      expect(card?.mergeState ?? null).toBeNull();
      const lines = (yield* CardActivity.list("card-1", 50)).map((l) => l.text);
      expect(lines).toContain(`Already on main in ${mainFix.slice(0, 9)}: moved to Done (not merged by this card)`);
      // The review run ended before any turn, and nothing failed.
      const runs = yield* CardRuns.listForCard("card-1", 10);
      expect(runs.filter((r) => r.kind === "review").map((r) => [r.state, r.threadId])).toEqual([["cancelled", null]]);
    }).pipe(Effect.scoped, Effect.provide(db)),
  );
});
