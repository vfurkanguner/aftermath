import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_SERVICES_KEY_PREFIX,
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  BOARD_WORKTREE_FILES_KEY_PREFIX,
} from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Worktrees from "../db/worktrees.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { gitTest } from "../test-support/git-test.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { SERVICES_UP_LINE } from "./worktree-env.js";

/*
 * AFT-596: a project declares the gitignored files a card needs and the services its tests need.
 * Through the real engine and suite runner, with a fake suite: a card's Test run whose Postgres is
 * down is held before any suite starts ("Postgres at 127.0.0.1:<port> is not reachable", the card
 * waiting for a service, never a failed test), its worktree already has the declared `.env` from
 * the checkout, and once Postgres answers the run goes on and passes.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const stub = <T>(): T =>
  new Proxy(
    {},
    {
      get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void),
    },
  ) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

/** An affected-tests plan that passes at once; logs that it ran and what `.env` it saw. */
const FAKE_SUITE = `${runs.guard()}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const plan = process.env.E2E_PLAN_FILE;
const go = process.env.E2E_GO_FILE;
fs.mkdirSync(path.dirname(plan), { recursive: true });
fs.writeFileSync(plan + ".tmp", JSON.stringify({ wholeSuite: false, tests: 1, suiteTests: 10, reserveMs: 0 }));
fs.renameSync(plan + ".tmp", plan);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ ev: "planned", env: fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : null }) + "\\n");
const t = setInterval(() => {
  if (!fs.existsSync(go)) return;
  clearInterval(t);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
    schemaVersion: "report-1",
    run: { durationMs: 5, results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: "passed" }],
      summary: { selected: 1, passed: 1, failed: 0 } },
  }));
  process.exit(0);
}, 20);
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a !== null ? a.port : 0;
      s.close(() => resolve(port));
    });
  });

gitTest(
  "AFT-596: a Test run whose service is down is held (an environment wait, no suite), with the declared files copied; it goes on once the service answers",
  { timeout: 60_000 },
  async () => {
    const root = runs.root("services-hold-");
    const script = join(root, "fake-suite.cjs");
    writeFileSync(script, FAKE_SUITE);
    const log = join(root, "events.jsonl");
    writeFileSync(log, "");
    const planned = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { ev: string; env: string | null });
    const until = (check: () => boolean, what: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 1000; i++) {
          if (check()) return;
          yield* Effect.sleep(20);
        }
        return yield* Effect.die(new Error(`timed out waiting for ${what}`));
      });

    // The project: `.env` gitignored, present in the checkout only.
    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    writeFileSync(join(proj, ".gitignore"), ".env\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    writeFileSync(join(proj, ".env"), "DATABASE_URL=postgres://localhost/app\n");
    git(proj, "worktree", "add", "-q", ".aftermath/worktrees/c", "-b", "aftermath/c");
    const tree = join(proj, ".aftermath", "worktrees", "c");
    writeFileSync(join(tree, "app.ts"), "export const a = 2;\n");
    // Its change has a test of its own: its Test run goes straight to the suite.
    mkdirSync(join(tree, "e2e"));
    writeFileSync(join(tree, "e2e", "x.spec.ts"), "// the card's own test\n");
    git(tree, "add", ".");
    git(tree, "commit", "-q", "-m", "card");
    expect(existsSync(join(tree, ".env"))).toBe(false);

    const port = await freePort();
    let postgres: Server | null = null;
    try {
      await runs.run(
        Effect.gen(function* () {
          const project = yield* Projects.insertOrGet({ name: "proj", path: proj });
          yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), `FAKE_LOG='${log}' '${process.execPath}' '${script}'`);
          yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, project.id), SUITE_UNSANDBOXED_ON);
          yield* Settings.set(projectKey(BOARD_WORKTREE_FILES_KEY_PREFIX, project.id), ".env");
          yield* Settings.set(projectKey(BOARD_SERVICES_KEY_PREFIX, project.id), `Postgres 127.0.0.1:${port}`);
          yield* Cards.insert({
            id: "c",
            projectId: project.id,
            column: "in_progress",
            rank: "a0",
            title: "Uses Postgres",
            description: "",
            agent: "claude",
            model: "m",
            permissionMode: "auto",
            accountId: "claude-default",
          });
          yield* Worktrees.insert({
            id: "wt-c",
            projectId: project.id,
            cardId: "c",
            threadId: null,
            path: tree,
            branch: "aftermath/c",
            baseRef: "refs/heads/main",
            baseSha,
            baseDirty: false,
            state: "active",
          });
          const engine = Context.get(
            yield* Layer.build(
              kanbanEngineLayer({ dataDir: root, pipelineDefault: false, serviceRecheckMs: 300 }).pipe(Layer.provide(services)),
            ),
            KanbanEngine,
          );

          // Into Test: held for Postgres, before any suite.
          yield* engine.move({ cardId: "c", toColumn: "test", toIndex: 0, confirmInterrupt: false });
          yield* until(() => engine.waitingForOf("c") === "service", "the Test run held for its service");
          expect(engine.serviceDownOf("c")).toMatch(new RegExp(`^Postgres at 127\\.0\\.0\\.1:${port} is not reachable\\. Start it`));
          // Held through several rechecks (300ms each) without ever starting again: the hold's timer
          // probes the service itself (review: no fetch, update from main or modules sync per recheck).
          for (let i = 0; i < 60; i++) {
            expect(engine.waitingForOf("c")).toBe("service");
            yield* Effect.sleep(25);
          }
          expect(engine.serviceDownOf("c")).not.toBeNull();
          expect(planned()).toEqual([]);
          const card = yield* Cards.get("c");
          expect(card._tag === "Some" ? card.value.attention : "gone").toBeNull();
          const held = (yield* CardActivity.list("c", 50)).map((a) => a.text).filter((t) => t.startsWith("Test run held"));
          expect(held).toHaveLength(1);
          expect(held[0]).toContain(`Postgres at 127.0.0.1:${port} is not reachable`);
          // The declared gitignored file is in the card's worktree, copied from the checkout.
          expect(readFileSync(join(tree, ".env"), "utf8")).toBe("DATABASE_URL=postgres://localhost/app\n");

          // Postgres comes up: the run goes on at the next check, and its suite passes.
          postgres = yield* Effect.promise(
            () =>
              new Promise<Server>((resolve) => {
                const s = createServer((c) => c.end()).listen(port, "127.0.0.1", () => resolve(s));
              }),
          );
          yield* until(() => planned().length === 1, "the suite once Postgres answers");
          expect(planned()[0]?.env).toBe("DATABASE_URL=postgres://localhost/app\n");
          yield* until(() => engine.testRunsRunning() === 0 && engine.waitingForOf("c") === null, "the Test run over");
          expect(engine.serviceDownOf("c")).toBeNull();
          expect((yield* CardActivity.list("c", 50)).map((a) => a.text)).toContain(SERVICES_UP_LINE);
        }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
      );
    } finally {
      const s = postgres as Server | null;
      if (s !== null) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  },
);
