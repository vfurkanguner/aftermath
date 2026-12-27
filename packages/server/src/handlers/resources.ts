import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import {
  NotFound,
  OwnerOnlySetting,
  ResourceRpcs,
  WORKTREES_DIR,
  type ResourceGroup,
  type ResourceSnapshot,
  type SpaceItem,
  type SpaceScan,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { liveAgentChildren } from "../agents/agent-pids.js";
import { liveTestTrees } from "../resources/live-tests.js";
import { slowingWork } from "../resources/slowing.js";
import { attributeProcesses, type OwnedTree, type ResourceRow, sampleProcesses } from "../resources/sample.js";
import { KanbanEngine } from "../kanban/engine.js";
import { readMachinePressure } from "../kanban/machine-load.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { dbBoundary, isRemoteNonOwner } from "./chat.js";
import { cardWorktreesDir } from "../git/worktree-location.js";
import { realpathOrSelf } from "../sandbox/policy.js";

/*
 * The status bar's Resources (contract: `@aftermath/contracts` resources.ts). Sampling runs only
 * when a window asks (every ~2 s while the popover is open, once a minute for the bar); one
 * sample serves every caller for `CACHE_MS`. A remote non-owner sees nothing and stops nothing.
 */

const CACHE_MS = 1_000;
const STOP_GRACE_MS = 1_500;
const STOP_POLL_MS = 100;
const DU = "/usr/bin/du";
const DU_TIMEOUT_MS = 120_000;
const KB = 1024;
const E2E_DIR = ".aftermath/e2e";
const CACHE_DIRS: ReadonlyArray<string> = ["node_modules/.cache", "node_modules/.vite"];

const EMPTY_TOTALS = { app: 0, agents: 0, terminals: 0, tests: 0, orphans: 0 };

/** The app's roots: the Electron main when this server is its utility process, else this server. */
const appRoots = (): number[] => {
  const port = (process as NodeJS.Process & { parentPort?: unknown }).parentPort;
  return port === undefined ? [process.pid] : [process.ppid, process.pid];
};

interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}
interface WorktreeRow {
  readonly path: string;
  readonly project_id: string;
  readonly card_id: string | null;
  readonly thread_id: string | null;
}
interface ThreadRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly agent: string;
  readonly parent_thread_id: string | null;
}
interface CardRow {
  readonly id: string;
  readonly title: string;
  readonly thread_id: string | null;
}
interface RunRow {
  readonly card_id: string;
  readonly thread_id: string;
}

const sum = (rows: ReadonlyArray<ResourceRow>, pick: (r: ResourceRow) => number): number => rows.reduce((n, r) => n + pick(r), 0);
const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The longest worktree (or project) path `cwd` is in. */
const placeOf = <T extends { readonly path: string }>(cwd: string, places: ReadonlyArray<T>): T | undefined => {
  let best: T | undefined;
  for (const p of places) {
    if ((cwd === p.path || cwd.startsWith(`${p.path}/`)) && (best === undefined || p.path.length > best.path.length)) best = p;
  }
  return best;
};

const group = (
  tree: OwnedTree,
  meta: Omit<ResourceGroup, "kind" | "rootPid" | "startedAt" | "cpu" | "rssBytes" | "processes">,
): ResourceGroup => {
  const processes = [...tree.processes].sort((a, b) => b.rssBytes - a.rssBytes);
  const root = tree.processes.find((p) => p.pid === tree.rootPid) ?? processes[0];
  return {
    ...meta,
    kind: tree.kind,
    rootPid: tree.rootPid,
    startedAt: root?.startedAt ?? 0,
    cpu: round1(sum(processes, (p) => p.cpu)),
    rssBytes: sum(processes, (p) => p.rssBytes),
    processes: processes.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, cpu: p.cpu, rssBytes: p.rssBytes, startedAt: p.startedAt })),
  };
};

const duBytes = (dir: string): Promise<number> =>
  new Promise((resolve) => {
    try {
      execFile(DU, ["-sk", dir], { timeout: DU_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } }, (error, stdout) => {
        // `du` exits 1 on an unreadable entry but still prints the total.
        const kb = Number(/^(\d+)/.exec(String(stdout ?? ""))?.[1]);
        resolve(Number.isFinite(kb) ? kb * KB : error === null ? 0 : 0);
      });
    } catch {
      resolve(0);
    }
  });

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signal = (pid: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(pid, sig);
  } catch {
    // gone already
  }
};

/** With the scripted agent the host running the suite is not the machine under test: it is slow only when the test says so. */
const testing = (): boolean => process.env.AFTERMATH_TEST_SCRIPTED_AGENT !== undefined;
const testSlow = (): boolean => testing() && process.env.AFTERMATH_TEST_MACHINE_SLOW === "1";

export const resourceHandlersLayer = ResourceRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const terminals = yield* TerminalService;
    const board = yield* KanbanEngine;
    /** Whether `threadId` is the card's live run thread (StopCard interrupts exactly that one). */
    const isLiveRunThread = (cardId: string | null, threadId: string | null): boolean =>
      cardId !== null && threadId !== null && board.liveRunOf(cardId)?.threadId === threadId;

    const snapshot = Effect.gen(function* () {
      const [sample, pressure] = yield* Effect.promise(() => Promise.all([sampleProcesses(), testing() ? null : readMachinePressure()]));
      const totalMemBytes = totalmem();
      if (sample === null) {
        const none: ResourceSnapshot = { sampledAt: Date.now(), totalMemBytes, totals: EMPTY_TOTALS, groups: [], sampled: false };
        return none;
      }
      const terms = yield* terminals.list;
      const trees = attributeProcesses(sample.rows, sample.args, {
        appRoots: appRoots(),
        tests: liveTestTrees(),
        agents: liveAgentChildren(),
        terminals: terms.map((t) => ({ pid: t.pid, terminalId: t.terminalId })),
      });
      const projects = yield* sql<ProjectRow>`SELECT id, name, path FROM projects`;
      const worktrees = yield* sql<WorktreeRow>`SELECT path, project_id, card_id, thread_id FROM worktrees WHERE state = 'active'`;
      const projectById = new Map(projects.map((p) => [p.id, p]));
      const threadIds = [...new Set(trees.flatMap((t) => (t.kind === "agent" && t.threadId !== null ? [t.threadId] : [])))];
      const threads = threadIds.length === 0 ? [] : yield* sql<ThreadRow>`SELECT id, project_id, title, agent, parent_thread_id FROM threads WHERE id IN ${sql.in(threadIds)}`;
      const threadById = new Map(threads.map((t) => [t.id, t]));
      const lookupThreads = [...new Set([...threadIds, ...threads.flatMap((t) => (t.parent_thread_id === null ? [] : [t.parent_thread_id]))])];
      const cards =
        lookupThreads.length === 0 ? [] : yield* sql<CardRow>`SELECT id, title, thread_id FROM cards WHERE thread_id IN ${sql.in(lookupThreads)}`;
      const runs =
        lookupThreads.length === 0 ? [] : yield* sql<RunRow>`SELECT card_id, thread_id FROM card_runs WHERE thread_id IN ${sql.in(lookupThreads)}`;
      const testCardIds = [...new Set(worktrees.flatMap((w) => (w.card_id === null ? [] : [w.card_id])))];
      const allCardIds = [...new Set([...runs.map((r) => r.card_id), ...testCardIds])];
      const cardTitles =
        allCardIds.length === 0 ? [] : yield* sql<{ id: string; title: string }>`SELECT id, title FROM cards WHERE id IN ${sql.in(allCardIds)}`;
      const cardTitle = new Map([...cards.map((c) => [c.id, c.title] as const), ...cardTitles.map((c) => [c.id, c.title] as const)]);
      const cardOfThread = new Map<string, string>();
      for (const c of cards) if (c.thread_id !== null) cardOfThread.set(c.thread_id, c.id);
      for (const r of runs) cardOfThread.set(r.thread_id, r.card_id);
      const cardFor = (threadId: string): string | null => {
        const direct = cardOfThread.get(threadId);
        if (direct !== undefined) return direct;
        const parent = threadById.get(threadId)?.parent_thread_id;
        return parent === null || parent === undefined ? null : (cardOfThread.get(parent) ?? null);
      };
      const project = (id: string | null | undefined) => (id === null || id === undefined ? undefined : projectById.get(id));

      const terminalNumber = new Map<string, number>();
      const perProject = new Map<string, number>();
      for (const t of terms) {
        const key = t.projectId ?? "";
        const n = (perProject.get(key) ?? 0) + 1;
        perProject.set(key, n);
        terminalNumber.set(t.terminalId, n);
      }
      const termById = new Map(terms.map((t) => [t.terminalId, t]));

      const merged = new Map<string, ResourceGroup>();
      const add = (g: ResourceGroup): void => {
        const prior = merged.get(g.id);
        if (prior === undefined) {
          merged.set(g.id, g);
          return;
        }
        const processes = [...prior.processes, ...g.processes].sort((a, b) => b.rssBytes - a.rssBytes);
        merged.set(g.id, {
          ...prior,
          cpu: round1(prior.cpu + g.cpu),
          rssBytes: prior.rssBytes + g.rssBytes,
          startedAt: Math.min(prior.startedAt, g.startedAt),
          processes,
        });
      };
      const none = { projectId: null, projectName: null, cwd: null, cardId: null, stopsCardRun: false, threadId: null, terminalId: null, agent: null };
      for (const tree of trees) {
        switch (tree.kind) {
          case "app":
            add(group(tree, { ...none, id: "app", label: "Aftermath" }));
            break;
          case "agent": {
            const thread = tree.threadId === null ? undefined : threadById.get(tree.threadId);
            const cardId = tree.threadId === null ? null : cardFor(tree.threadId);
            const p = project(thread?.project_id);
            const wt = tree.threadId === null ? undefined : worktrees.find((w) => w.thread_id === tree.threadId);
            add(
              group(tree, {
                ...none,
                id: tree.threadId === null ? `agent:account:${tree.rootPid}` : `agent:${tree.threadId}`,
                label: (cardId === null ? undefined : cardTitle.get(cardId)) ?? thread?.title ?? "Account sign-in",
                projectId: p?.id ?? null,
                projectName: p?.name ?? null,
                cwd: wt?.path ?? p?.path ?? null,
                cardId,
                stopsCardRun: isLiveRunThread(cardId, tree.threadId),
                threadId: tree.threadId,
                agent: thread?.agent ?? null,
              }),
            );
            break;
          }
          case "terminal": {
            const t = termById.get(tree.terminalId);
            const p = project(t?.projectId);
            const wt = t?.threadId === null || t?.threadId === undefined ? undefined : worktrees.find((w) => w.thread_id === t.threadId);
            add(
              group(tree, {
                ...none,
                id: `terminal:${tree.terminalId}`,
                label: `Terminal ${terminalNumber.get(tree.terminalId) ?? 1}`,
                projectId: p?.id ?? null,
                projectName: p?.name ?? null,
                cwd: wt?.path ?? p?.path ?? null,
                threadId: t?.threadId ?? null,
                terminalId: tree.terminalId,
              }),
            );
            break;
          }
          case "test": {
            const wt = placeOf(tree.cwd, worktrees);
            const p = project(wt?.project_id) ?? placeOf(tree.cwd, projects);
            const cardId = wt?.card_id ?? null;
            add(
              group(tree, {
                ...none,
                id: `test:${tree.rootPid}`,
                label: cardId === null ? "Main check tests" : `Tests · ${cardTitle.get(cardId) ?? "card"}`,
                projectId: p?.id ?? null,
                projectName: p?.name ?? null,
                cwd: tree.cwd,
                cardId,
                // The suite belongs to the card's live (test) run; StopCard ends it.
                stopsCardRun: cardId !== null && board.liveRunOf(cardId) !== undefined,
              }),
            );
            break;
          }
          case "orphan": {
            const root = tree.processes.find((r) => r.pid === tree.rootPid);
            const command = sample.args.get(tree.rootPid) ?? "";
            const wt = worktrees.find((w) => command.includes(w.path));
            const p = project(wt?.project_id) ?? projects.find((pr) => command.includes(`${pr.path}/`));
            add(
              group(tree, {
                ...none,
                id: `orphan:${tree.rootPid}:${root?.startedAt ?? 0}`,
                label: root?.name ?? "process",
                projectId: p?.id ?? null,
                projectName: p?.name ?? null,
                cardId: wt?.card_id ?? null,
              }),
            );
            break;
          }
        }
      }
      const groups = [...merged.values()];
      const total = (kind: ResourceGroup["kind"]): number => groups.filter((g) => g.kind === kind).reduce((n, g) => n + g.rssBytes, 0);
      // Every thread, when a test says so: the window counts only those at work.
      const slowing = testSlow()
        ? (yield* sql<{ id: string }>`SELECT id FROM threads WHERE parent_thread_id IS NULL`).map((t) => ({ threadId: t.id, cardId: null }))
        : slowingWork({
            pressure: pressure?.kind ?? null,
            groups,
            totalMemBytes,
            cpus: availableParallelism(),
            rootOf: (id) => threadById.get(id)?.parent_thread_id ?? id,
          });
      const result: ResourceSnapshot = {
        sampledAt: Date.now(),
        totalMemBytes,
        totals: { app: total("app"), agents: total("agent"), terminals: total("terminal"), tests: total("test"), orphans: total("orphan") },
        groups,
        sampled: true,
        slowing,
        boardRuns: board.usedSlots(),
      };
      return result;
    });

    let cached: { at: number; value: ResourceSnapshot } | undefined;
    const sampleCached = Effect.gen(function* () {
      if (cached !== undefined && Date.now() - cached.at < CACHE_MS) return cached.value;
      const value = yield* snapshot;
      cached = { at: Date.now(), value };
      return value;
    });

    const emptySnapshot = (): ResourceSnapshot => ({
      sampledAt: Date.now(),
      totalMemBytes: totalmem(),
      totals: EMPTY_TOTALS,
      groups: [],
      sampled: false,
    });

    const ownerOnly: Effect.Effect<void, OwnerOnlySetting> = Effect.flatMap(isRemoteNonOwner, (nonOwner) =>
      nonOwner ? Effect.fail(new OwnerOnlySetting({})) : Effect.void,
    );

    return {
      SampleResources: () =>
        Effect.flatMap(isRemoteNonOwner, (nonOwner) => (nonOwner ? Effect.sync(emptySnapshot) : Effect.orDie(sampleCached))).pipe(
          // A sample that fails reads as "not sampled", never as an error on the status bar.
          Effect.catchDefect(() => Effect.sync(emptySnapshot)),
        ),
      StopOrphanProcess: ({ pid, startedAt }) =>
        ownerOnly.pipe(
          Effect.andThen(terminals.list),
          Effect.flatMap((terms) =>
            Effect.promise(async () => {
              const find = async () => {
                const sample = await sampleProcesses();
                if (sample === null) return undefined;
                // Only what is still an orphan with that start time: no live owner claims it.
                const trees = attributeProcesses(sample.rows, sample.args, {
                  appRoots: appRoots(),
                  tests: liveTestTrees(),
                  agents: liveAgentChildren(),
                  terminals: terms.map((t) => ({ pid: t.pid, terminalId: t.terminalId })),
                });
                return trees.find((t) => t.kind === "orphan" && t.rootPid === pid && t.processes.find((p) => p.pid === pid)?.startedAt === startedAt);
              };
              const tree = await find();
              if (tree === undefined) return false;
              const procs = tree.processes.map((p) => ({ pid: p.pid, startedAt: p.startedAt }));
              for (const p of procs) signal(p.pid, "SIGTERM");
              const deadline = Date.now() + STOP_GRACE_MS;
              while (Date.now() < deadline && procs.some((p) => isAlive(p.pid))) {
                await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
              }
              if (procs.some((p) => isAlive(p.pid))) {
                const fresh = await sampleProcesses();
                const still = new Map((fresh?.rows ?? []).map((r) => [r.pid, r.startedAt]));
                for (const p of procs) if (still.get(p.pid) === p.startedAt) signal(p.pid, "SIGKILL");
              }
              cached = undefined;
              return true;
            }),
          ),
          Effect.flatMap((stopped) => (stopped ? Effect.void : Effect.fail(new NotFound({ what: "process", id: String(pid) })))),
        ),
      ScanWorkspaceSpace: () =>
        ownerOnly.pipe(
          Effect.andThen(Effect.orDie(sql<ProjectRow>`SELECT id, name, path FROM projects`)),
          Effect.flatMap((projects) =>
            Effect.promise(async () => {
              const wanted: Array<Omit<SpaceItem, "bytes">> = [];
              for (const p of projects) {
                const base = { projectId: p.id, projectName: p.name };
                wanted.push({ ...base, kind: "worktrees", label: "Card worktrees", path: cardWorktreesDir(realpathOrSelf(p.path)) });
                // AFT-584: worktrees not yet moved out of the project.
                wanted.push({ ...base, kind: "worktrees", label: "Card worktrees (old location)", path: join(p.path, WORKTREES_DIR) });
                wanted.push({ ...base, kind: "e2e", label: "E2e artifacts", path: join(p.path, E2E_DIR) });
                for (const dir of CACHE_DIRS) wanted.push({ ...base, kind: "cache", label: "Build caches", path: join(p.path, dir) });
              }
              const present = wanted.filter((w) => existsSync(w.path));
              const items = await Promise.all(present.map(async (w) => ({ ...w, bytes: await duBytes(w.path) })));
              const scan: SpaceScan = {
                scannedAt: Date.now(),
                totalBytes: items.reduce((n, i) => n + i.bytes, 0),
                items: items.filter((i) => i.bytes > 0).sort((a, b) => b.bytes - a.bytes),
              };
              return scan;
            }),
          ),
          dbBoundary("ScanWorkspaceSpace"),
        ),
    };
  }),
);
