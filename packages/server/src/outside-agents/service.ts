import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AgentId,
  type AgentInfo,
  type AppSettings,
  NotFound,
  OUTSIDE_EMPTY,
  type OutsideAgent,
  type OutsidePermission,
  type OutsideState,
} from "@aftermath/contracts";
import { Context, Effect, Option, Scope, Stream, SubscriptionRef } from "effect";
import type { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import { resolveAccountFor } from "../accounts/resolve.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Cards from "../db/cards.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import type { BoardServiceShape } from "../kanban/board-service.js";
import { installCommand, PORT_FILE, typedCommand } from "./command.js";
import { type Endpoint, openEndpoint, outsideHandler } from "./endpoint.js";
import { answerMcp, type McpAnswer } from "./mcp.js";
import { OutsideRegistry, readStore } from "./registry.js";
import { makeTerminalSignIn, runTerminal } from "./terminal.js";
import { callOutsideTool, OUTSIDE_INSTRUCTIONS, type OutsideLog, type OutsideWorld, toolsFor } from "./tools.js";

/*
 * Outside agents: the listener while the owner's switch is on, the agents they let in, and the
 * app's own services behind the tools. Kept in one row of the settings table (`outsideAgents`).
 */

const STORE_KEY = "outsideAgents";
/** Threads agents from outside may have at work at once. */
const WORKING_MAX = 8;

export interface OutsideAgentsShape {
  readonly watch: Stream.Stream<OutsideState>;
  readonly answer: (p: { readonly id: string; readonly allow: boolean; readonly permission: OutsidePermission; readonly projectIds: ReadonlyArray<string> | null }) => Effect.Effect<void, NotFound>;
  readonly update: (p: { readonly id: string; readonly permission: OutsidePermission; readonly projectIds: ReadonlyArray<string> | null }) => Effect.Effect<void, NotFound>;
  readonly disconnect: (id: string) => Effect.Effect<void, NotFound>;
}
export class OutsideAgents extends Context.Service<OutsideAgents, OutsideAgentsShape>()("aftermath/OutsideAgents") {}

export interface OutsideDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly dataDir: string;
  readonly version: string;
  /** The port tried first; 0: any. */
  readonly port: number;
  readonly settings: Stream.Stream<AppSettings>;
  readonly chat: Pick<ChatServiceShape, "getAgents" | "watchWorkspace" | "createThreadInternal" | "sendOutside" | "turnActivity" | "activity">;
  readonly board: Pick<BoardServiceShape, "create">;
  readonly accounts: AccountServiceShape;
  readonly now?: () => number;
}

/** What went wrong, in words an agent can pass on. */
const wordsOf = (e: unknown): string => {
  const tag = typeof e === "object" && e !== null ? (e as { readonly _tag?: unknown })._tag : undefined;
  switch (tag) {
    case "ThreadBusy":
      return "The thread still works on something. Call wait_for_answer first.";
    case "NotFound":
      return "It is not there any more.";
    case "AccountInvalid":
    case "AccountNotFound":
      return "That agent has no account in Aftermath. The owner can add one in Settings.";
    case "CardInvalid":
      return "The board did not take the card: its title or description is empty or too long, or the board is full.";
    default:
      return e instanceof Refused ? e.message : "Aftermath could not do that.";
  }
};
class Refused extends Error {}

/** A step an agent asked for, after "Asked to": "run “git push”", "change “cart.ts”". */
export const stepOf = (toolName: string, input: unknown): string => {
  const given = (typeof input === "object" && input !== null ? input : {}) as Readonly<Record<string, unknown>>;
  const line = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim().split("\n")[0]!.slice(0, 80) : undefined);
  const command = line(given.command);
  if (command !== undefined) return `run “${command}”`;
  const file = line(given.file_path)?.split("/").at(-1);
  return file === undefined ? `use ${toolName}` : `${toolName === "Read" ? "read" : "change"} “${file}”`;
};

export const makeOutsideAgents = (deps: OutsideDeps): Effect.Effect<OutsideAgentsShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { chat } = deps;
    const now = deps.now ?? Date.now;
    const withDb = Effect.provideContext(deps.db);
    const stored = yield* Settings.get(STORE_KEY).pipe(withDb);
    const state = yield* SubscriptionRef.make<OutsideState>(OUTSIDE_EMPTY);
    let endpoint: Endpoint | null = null;
    let failed = false;
    /** threadId → requests that wait for the owner, and what they are about. */
    const asked = new Map<string, Map<string, string>>();

    // Written in order; the newest state wins.
    let writing: Promise<void> = Promise.resolve();
    const publish = (): void => {
      Effect.runSync(
        SubscriptionRef.set(state, {
          url: endpoint === null ? null : `http://localhost:${endpoint.port}/mcp`,
          failed,
          moved: endpoint !== null && registry.port !== null && registry.port !== endpoint.port,
          command: typedCommand(deps.dataDir, homedir()),
          agents: registry.agents(),
          requests: endpoint === null ? [] : registry.requests(),
          turns: registry.turns(),
        }),
      );
    };
    const registry = new OutsideRegistry(readStore(Option.getOrUndefined(stored)), now, (store, saved) => {
      publish();
      if (saved) writing = writing.then(() => Effect.runPromise(Settings.set(STORE_KEY, JSON.stringify(store)).pipe(withDb, Effect.catchCause(() => Effect.logError("[server] outside agents: not saved")))));
    });

    const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> => Effect.runPromise(effect.pipe(withDb));
    const workspace = () => run(Stream.runHead(chat.watchWorkspace()).pipe(Effect.map(Option.getOrElse(() => ({ projects: [] })))));
    const threads = async () => (await workspace()).projects.flatMap((p) => p.threads).filter((t) => !t.hidden);
    const working = (): number => new Set(registry.turns().filter((t) => chat.turnActivity(t.threadId)?.turnId === t.turnId).map((t) => t.threadId)).size;
    const room = (): void => {
      if (working() >= WORKING_MAX) throw new Refused("Too many threads you started are at work. Wait for one of them first.");
    };
    const signedIn = (kind: AgentId): Promise<boolean> =>
      run(deps.accounts.defaultFor(kind).pipe(Effect.map((a) => a.status === "ok"), Effect.catchCause(() => Effect.succeed(false))));
    const agentFor = async (wanted: AgentId | undefined): Promise<AgentInfo | undefined> => {
      const all = chat.getAgents();
      if (wanted !== undefined) return all.find((a) => a.id === wanted);
      for (const a of all) if (await signedIn(a.id)) return a;
      return all[0];
    };
    const world: OutsideWorld = {
      projects: () => run(Projects.list()),
      threads: async (projectId) => (await threads()).filter((t) => t.projectId === projectId).toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
      thread: async (id) => (await threads()).find((t) => t.id === id),
      words: (threadId, turns) => run(Events.latestWords(threadId, turns)),
      cards: async (projectId) => (await run(Cards.listByProject(projectId))).map(({ id, title, description, column }) => ({ id, title, description, column })),
      agents: () => chat.getAgents().map((a) => ({ id: a.id, label: a.label })),
      start: async ({ projectId, title, text, agent, permissionMode }) => {
        room();
        // As a new thread of the owner's: the first agent that is signed in, its first model, its usual account.
        const by = await agentFor(agent);
        const model = by?.models[0]?.id;
        if (by === undefined || model === undefined) throw new Refused("Aftermath has no agent to work with yet.");
        return run(
          Effect.gen(function* () {
            const accountId = yield* resolveAccountFor(deps.accounts, by.id as AgentId, undefined);
            // `ownerChat` false: sandboxed, whatever the owner chose for their own threads.
            const thread = yield* chat.createThreadInternal({ projectId, agent: by.id, model, permissionMode, title, accountId, ownerChat: false });
            const { turnId } = yield* chat.sendOutside(thread.id, text);
            return { threadId: thread.id, turnId };
          }),
        );
      },
      send: (threadId, text) => {
        room();
        return run(chat.sendOutside(threadId, text));
      },
      addCard: ({ projectId, title, description, permissionMode, madeBy }) =>
        run(deps.board.create({ projectId, column: "backlog", title, description, permissionMode, createdByTask: { label: madeBy, runId: null }, keepSandboxed: true })),
      turn: async (threadId, turnId) => {
        if (chat.turnActivity(threadId)?.turnId === turnId) return { state: (asked.get(threadId)?.size ?? 0) > 0 ? "waiting" : "running", answer: null };
        const end = await run(Events.endOfTurn(threadId, turnId));
        if (end === null) return { state: "running", answer: null };
        const answer = await run(Events.lastReplyOfTurn(threadId, turnId));
        return { state: end.how, answer: end.how === "failed" ? (end.message ?? answer) : answer };
      },
    };

    const caller = (agent: OutsideAgent) => {
      const log: OutsideLog = {
        sent: (threadId, turnId, title, first) => {
          registry.sent(agent, threadId, turnId);
          registry.did(agent.id, { kind: first ? "thread" : "message", about: title, threadId });
        },
        card: (projectName) => registry.did(agent.id, { kind: "card", about: projectName, threadId: null }),
        answered: (turnId) => registry.answered(turnId),
        ownTurn: (threadId) => registry.turns().findLast((t) => t.threadId === threadId && t.name === agent.name && t.kind === agent.kind)?.turnId,
      };
      const tools = toolsFor(agent);
      return {
        tools,
        call: async (name: string, input: Readonly<Record<string, unknown>>): Promise<McpAnswer> => {
          if (!tools.some((t) => t.name === name)) return { text: "It may only look. Change that in Aftermath, Settings › Outside agents.", isError: true };
          return callOutsideTool(world, log, agent, name, input).catch((e: unknown) => ({ text: wordsOf(e), isError: true }));
        },
      };
    };
    const handlers = {
      mcp: (agent: OutsideAgent, message: unknown) => answerMcp(message, { version: deps.version, instructions: OUTSIDE_INSTRUCTIONS, ...caller(agent) }),
      terminal: (agent: OutsideAgent, args: ReadonlyArray<string>, cwd: string) => runTerminal(args, cwd, caller(agent).call),
      terminalSignIn: makeTerminalSignIn(registry),
    };

    const portFile = join(deps.dataDir, PORT_FILE);
    const open = async (): Promise<void> => {
      endpoint = await openEndpoint(registry.port ?? deps.port, (port) => outsideHandler(registry, port, handlers)).catch(() => null);
      failed = endpoint === null;
      if (endpoint !== null) {
        registry.keepPort(endpoint.port);
        writeFileSync(portFile, String(endpoint.port), { mode: 0o600 });
        installCommand(deps.dataDir);
      }
      publish();
    };
    const shut = async (): Promise<void> => {
      const was = endpoint;
      endpoint = null;
      failed = false;
      registry.clear();
      rmSync(portFile, { force: true });
      await was?.close();
    };
    yield* Effect.addFinalizer(() => Effect.promise(async () => {
      await shut();
      await writing;
    }));

    yield* deps.settings.pipe(
      Stream.map((s) => s.outside.allowed),
      Stream.changes,
      Stream.runForEach((on) => Effect.promise(() => (on ? open() : shut())).pipe(Effect.catchCause(() => Effect.logError("[server] outside agents: the listener could not change")))),
      Effect.forkScoped,
    );
    // A step the owner said no to is on the agent's list; one that waits is told to who waits for the answer.
    yield* chat.activity.pipe(
      Stream.runForEach((a) => {
        if (a.type === "approval-requested") {
          asked.set(a.threadId, new Map(asked.get(a.threadId)).set(a.requestId, stepOf(a.toolName, a.input)));
        } else if (a.type === "turn-ended") {
          asked.delete(a.threadId);
        } else if (a.type === "approval-resolved") {
          const what = asked.get(a.threadId)?.get(a.requestId);
          asked.get(a.threadId)?.delete(a.requestId);
          const sender = registry.senderOf(a.turnId);
          if (sender !== undefined && what !== undefined)
            return Events.wasDenied(a.threadId, a.turnId, a.requestId).pipe(
              withDb,
              Effect.map((no) => (no ? registry.did(sender.id, { kind: "refused", about: what, threadId: a.threadId }) : undefined)),
              Effect.catchCause(() => Effect.void),
            );
        }
        return Effect.void;
      }),
      Effect.forkScoped,
    );

    const found = (id: string, ok: boolean) => (ok ? Effect.void : Effect.fail(new NotFound({ what: "outside agent", id })));
    return {
      watch: Stream.unwrap(Effect.sync(() => {
        publish();
        return SubscriptionRef.changes(state);
      })),
      answer: ({ id, ...a }) => Effect.suspend(() => found(id, registry.answer(id, a))),
      update: ({ id, permission, projectIds }) => Effect.suspend(() => found(id, registry.update(id, permission, projectIds))),
      disconnect: (id) => Effect.suspend(() => found(id, registry.disconnect(id))),
    };
  });
