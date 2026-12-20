import { randomUUID } from "node:crypto";
import { DEFAULT_MODEL_ID, type ThreadEvent, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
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

/** The worktree rows the runner's turns made, by path (marked removed once the run is dropped). */
const rows = new Map<string, string>();

/** The run's worktree is gone: its row too (so no chat or terminal reaches for it). */
export const forgetRunnerWorktree = (path: string, sql: SqlClient.SqlClient): Effect.Effect<void> =>
  Effect.suspend(() => {
    const id = rows.get(path);
    if (id === undefined) return Effect.void;
    rows.delete(path);
    return Worktrees.setState(id, ["active", "creating", "stale"], "removed").pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.ignore);
  });

/** Once per chat service: the runner chats' turns get their relayed board tools. */
export const registerRunnerTools = (chat: ChatServiceShape) => chat.addTurnTools((t) => relayed.get(t.threadId) ?? []);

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
      const account = yield* deps.accounts.defaultFor("claude");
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
      rows.set(t.worktreePath, worktreeId);
      const thread = yield* deps.chat.createThreadInternal({
        projectId: t.projectId,
        agent: "claude",
        model: DEFAULT_MODEL_ID,
        permissionMode: "auto",
        title: `${t.cardKey} ${t.column === "review" ? "review" : "run"}: ${t.title}`.slice(0, 200),
        accountId: account.id,
        bindWorktreeId: worktreeId,
        hidden: true,
        ownerChat: false,
      });
      relayed.set(thread.id, t.tools);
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
      return ended ?? { outcome: "failed" as const, message: "The runner's turn ended without an outcome" };
    }).pipe(
      Effect.catch((e) => Effect.succeed({ outcome: "failed" as const, message: `The runner could not run the turn (${(e as { _tag?: string })._tag ?? "error"})` })),
    );
