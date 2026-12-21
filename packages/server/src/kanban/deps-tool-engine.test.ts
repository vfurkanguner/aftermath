import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Fiber, Layer } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import type { CheckOutcome } from "./merge-checks.js";
import { DEPS_BUSY, DEPS_NOT_A_CARD_RUN, DEPS_REVIEW_RUN, depsToolAnswer, MODULES_STAMP } from "./worktree-modules.js";

/*
 * AFT-600 (`board_install_dependencies`): BRO-16 could not `pnpm add -Dw e2e` in its worktree
 * (pnpm wrote through the mirror's links into main's store: ERR_PNPM_ENOENT). Mid-run, the card's
 * agent edits its package.json and asks the engine: the card gets its own install (the mirror goes,
 * the lockfile follows), and its tests resolve the new package. A card that changed no dependency
 * keeps main's mirror; a review installs nothing.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const quiet = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void) }) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, quiet<ChatService["Service"]>()),
  Layer.succeed(AccountService, quiet<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, quiet<ThreadHub["Service"]>()),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const LOCK = "lockfileVersion: '9.0'\n";

gitTest("a card that adds a dependency mid-run gets its own install and its tests use it; one that adds none keeps the mirror", { timeout: 60_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deps-tool-")));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, ".gitignore"), "node_modules\n");
  writeFileSync(join(proj, "package.json"), '{"name":"r","devDependencies":{"react":"1"}}\n');
  writeFileSync(join(proj, "pnpm-lock.yaml"), LOCK);
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  // Main's install, current with its lockfile (a hoisted layout: real package folders).
  mkdirSync(join(proj, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(proj, "node_modules", ".pnpm", "lock.yaml"), LOCK);
  mkdirSync(join(proj, "node_modules", "react"));
  writeFileSync(join(proj, "node_modules", "react", "index.js"), 'module.exports = "react";\n');
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo = join(proj, ".aftermath", "worktrees", "t");

  const installs: string[] = [];
  /** pnpm's part, faked: the package the card's package.json now names, and the lockfile updated. */
  const install = (cwd: string) =>
    Effect.sync(() => {
      installs.push(cwd);
      mkdirSync(join(cwd, "node_modules", "e2e"), { recursive: true });
      writeFileSync(join(cwd, "node_modules", "e2e", "index.js"), 'module.exports = "e2e ok";\n');
      writeFileSync(join(cwd, "pnpm-lock.yaml"), `${LOCK}# e2e@1\n`);
      return { kind: "passed" } as CheckOutcome;
    });

  const db = dbLayer(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo,
        branch: "aftermath/t",
        baseRef: "refs/heads/main",
        baseSha,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      const call = (kind: "first" | "fix" | "review") =>
        engine.installDependenciesFor({ runId: "run-1", cardId: "card-1", projectId: project.id, kind, install });

      // A turn that is no card run, and a review: refused, nothing installed.
      expect(yield* engine.installDependencies({ threadId: "nope", turnId: "nope" })).toEqual({ refused: DEPS_NOT_A_CARD_RUN });
      expect(yield* call("review")).toEqual({ refused: DEPS_REVIEW_RUN });

      // No dependency change yet: main's mirror, no install.
      const unchanged = yield* call("first");
      expect("sync" in unchanged && unchanged.sync.kind).toBe("mirrored");
      expect(installs).toEqual([]);
      expect(lstatSync(join(repo, "node_modules", "react")).isSymbolicLink()).toBe(true);

      // The agent adds a devDependency by hand (what `pnpm add -Dw e2e` could not do over the mirror).
      writeFileSync(join(repo, "package.json"), '{"name":"r","devDependencies":{"react":"1","e2e":"1"}}\n');
      const added = yield* call("first");
      expect(added).toEqual({ sync: { kind: "installed" } });
      expect(installs).toEqual([realpathSync(repo)]);
      expect(depsToolAnswer({ kind: "installed" }).note).toContain("pnpm-lock.yaml");
      // The mirror went before the install (pnpm never writes through main's links)…
      expect(existsSync(join(repo, "node_modules", "react"))).toBe(false);
      expect(readFileSync(join(repo, "node_modules", MODULES_STAMP), "utf8")).toContain('"mode":"install"');
      // …and the card's code resolves the new package.
      expect(execFileSync(process.execPath, ["-e", 'console.log(require("e2e"))'], { cwd: repo, encoding: "utf8" }).trim()).toBe("e2e ok");
      // Main's checkout is untouched (it is installed again after the card merges).
      expect(existsSync(join(proj, "node_modules", "e2e"))).toBe(false);

      // Called again (or the next run's sync): the install stamp covers the updated lockfile.
      expect(yield* call("fix")).toEqual({ sync: { kind: "current" } });
      expect(installs).toHaveLength(1);

      // AFT-600 review: a turn stopped mid-install leaves pnpm running; the card stays held until
      // the install itself ends (a second call is refused, never a second pnpm in node_modules).
      writeFileSync(join(repo, "package.json"), '{"name":"r","devDependencies":{"react":"1","e2e":"2"}}\n');
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let finished = false;
      const slow = (cwd: string) =>
        Effect.promise(async () => {
          installs.push(cwd);
          await gate;
          finished = true;
          return { kind: "passed" } as CheckOutcome;
        });
      const stopped = yield* Effect.forkChild(
        engine.installDependenciesFor({ runId: "run-2", cardId: "card-1", projectId: project.id, kind: "fix", install: slow }),
      );
      for (let i = 0; i < 200 && installs.length < 2; i++) yield* Effect.sleep(10);
      expect(installs).toHaveLength(2);
      yield* Fiber.interrupt(stopped);
      expect(finished).toBe(false);
      expect(yield* call("fix")).toEqual({ refused: DEPS_BUSY });
      release();
      for (let i = 0; i < 200 && !finished; i++) yield* Effect.sleep(10);
      // The hold lifts once the install's own clean-up has run (a moment after it finished): under a
      // loaded full-suite run a fixed short sleep was not always enough, so wait for it (bounded).
      let after: unknown = yield* call("fix");
      for (let i = 0; i < 250 && JSON.stringify(after) === JSON.stringify({ refused: DEPS_BUSY }); i++) {
        yield* Effect.sleep(20);
        after = yield* call("fix");
      }
      expect(after).toEqual({ sync: { kind: "current" } });
    }).pipe(Effect.scoped, Effect.provide(db)),
  );
});
