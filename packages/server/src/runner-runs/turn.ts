import { randomUUID } from "node:crypto";
import { type AgentId, DEFAULT_MODEL_ID, type ThreadEvent, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape, TurnPromptOptions } from "../chat/chat-service.js";
import * as Worktrees from "../db/worktrees.js";
import type { RunnerTurn } from "./host.js";

/*
 * Runner runs (AFT-630), the runner's turn: a hidden chat of this machine's project, bound to the
 * run's worktree (its cwd), on this machine's default Claude account (signed in here: nothing
 * crosses machines), started like a card's turn (`sendFromBoard`: unattended, sandboxed with this
 * platform's sandbox, seatbelt on macOS, bubblewrap on Linux). Its text and tool calls go to the
 * Mac line by line; the card's board tools are the relayed ones the Mac sent (`RunnerTurn.tools`).
 */

/** Relayed tools per runner chat, handed to the chat's turn by the provider `registerRunnerTools` adds. */
const relayed = new Map<string, ReadonlyArray<TurnToolServer>>();

/** The board's instructions and the tools it may not use, per runner chat (the Mac's, for the card's turn). */
const instructed = new Map<string, TurnPromptOptions>();

/** The worktree row and hidden chat each runner turn made, by worktree path (both go with the run). */
const rows = new Map<string, { readonly worktreeId: string; threadId: string | null }>();

/** The run's worktree is gone: its row too (so no chat or terminal reaches for it), and its hidden chat. */
export const forgetRunnerWorktree = (path: string, sql: SqlClient.SqlClient, chat: ChatServiceShape): Effect.Effect<void> =>
  Effect.suspend(() => {
    const row = rows.get(path);
    if (row === undefined) return Effect.void;
    rows.delete(path);
    return Effect.all([
      row.threadId === null ? Effect.void : chat.deleteThread(row.threadId).pipe(Effect.ignore),
      Worktrees.setState(row.worktreeId, ["active", "creating", "stale"], "removed").pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.ignore),
    ]).pipe(Effect.asVoid);
  });

/**
 * Once per chat service: the runner chats' turns get their relayed board tools, and the board's
 * instructions for the turn (its column preset) and its disallowed tools (a review's write tools),
 * as the card's turn gets them on the Mac.
 */
export const registerRunnerTools = (chat: ChatServiceShape) => {
  chat.addTurnTools((t) => relayed.get(t.threadId) ?? []);
  chat.addTurnPrompt((t) => Effect.succeed(instructed.get(t.threadId) ?? {}));
};

/** The model to run: the card's, when this machine's agent offers it; else the agent's default. */
export const runnerModel = (chat: ChatServiceShape, agent: AgentId, model: string): string =>
  chat.getAgents().find((a) => a.id === agent)?.models.some((m) => m.id === model) === true ? model : DEFAULT_MODEL_ID;

const endOf = (e: ThreadEvent): { outcome: "completed" | "failed" | "interrupted"; message: string | null } | null => {
  switch (e.body.type) {
    case "turn-completed":
      return { outcome: "completed", message: null };
    case "turn-failed":
      return { outcome: "failed", message: e.body.message };
    case "turn-interrupted":
      return { outcome: "interrupted", message: `Interrupted on the runner (${e.body.reason})` };
    default:
      return null;
  }
};

export const makeRunnerTurn = (deps: { readonly chat: ChatServiceShape; readonly accounts: AccountServiceShape; readonly sql: SqlClient.SqlClient }) =>
  (t: RunnerTurn) =>
    Effect.gen(function* () {
      const account = yield* deps.accounts.defaultFor(t.agent);
      const worktreeId = randomUUID();
      yield* Worktrees.insert({
        id: worktreeId,
        projectId: t.projectId,
        cardId: null,
        threadId: null,
        path: t.worktreePath,
        branch: t.branch,
        baseRef: null,
        baseSha: t.baseSha,
        baseDirty: false,
        origin: "chat",
      }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));
      const row = { worktreeId, threadId: null as string | null };
      rows.set(t.worktreePath, row);
      const thread = yield* deps.chat.createThreadInternal({
        projectId: t.projectId,
        agent: t.agent,
        model: runnerModel(deps.chat, t.agent, t.model),
        permissionMode: "auto",
        title: `${t.cardKey} ${t.column === "review" ? "review" : "run"}: ${t.title}`.slice(0, 200),
        accountId: account.id,
        bindWorktreeId: worktreeId,
        hidden: true,
        ownerChat: false,
        shared: true,
        // The card-turn profile, as on the Mac that owns the card: the allowlisted env, rule files
        // guarded, questions and approvals refused rather than waiting for an owner who never sees
        // this hidden chat, and the process tree killed on failure. Sandboxed ("on", the insert's).
        unattended: true,
      });
      row.threadId = thread.id;
      relayed.set(thread.id, t.tools);
      instructed.set(thread.id, {
        // Review of AFT-630: a card's run here loads what it loads on the Mac (AFT-612): the
        // project's setup and the plugins it allowed, never this account's own hooks or plugins.
        boardRun: true,
        ...(t.systemPromptAppend === null ? {} : { systemPromptAppend: t.systemPromptAppend }),
        ...(t.disallowedTools.length === 0 ? {} : { disallowedTools: t.disallowedTools }),
      });
      const events = yield* deps.chat.subscribeThread(thread.id, 0);
      const { turnId } = yield* deps.chat.sendFromBoard(thread.id, t.prompt, []);
      let text = "";
      let part = "";
      const flush = () => {
        if (text.trim() !== "") t.emit("text", text.trim());
        text = "";
      };
      let ended: { outcome: "completed" | "failed" | "interrupted"; message: string | null } | null = null;
      yield* events.pipe(
        Stream.filter((e) => e.turnId === turnId),
        Stream.takeUntil((e) => endOf(e) !== null),
        Stream.runForEach((e) =>
          Effect.sync(() => {
            const b = e.body;
            if (b.type === "text-delta" && b.parentToolCallId === undefined) {
              if (b.partId !== part) flush();
              part = b.partId;
              text += b.text;
            } else if (b.type === "tool-call") {
              flush();
              t.emit("tool", b.name);
            }
            const end = endOf(e);
            if (end !== null) {
              flush();
              ended = end;
            }
          }),
        ),
      );
      relayed.delete(thread.id);
      instructed.delete(thread.id);
      return ended ?? { outcome: "failed" as const, message: "The runner's turn ended without an outcome" };
    }).pipe(
      Effect.catch((e) => Effect.succeed({ outcome: "failed" as const, message: `The runner could not run the turn (${(e as { _tag?: string })._tag ?? "error"})` })),
    );
