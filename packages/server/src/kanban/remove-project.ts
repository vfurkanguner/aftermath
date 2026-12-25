import { canLeaveProject, ProjectRemoveRefused } from "@aftermath/contracts";
import { Effect } from "effect";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { BoardServiceShape } from "./board-service.js";
import type { KanbanEngineShape } from "./engine.js";

/**
 * Removes a project (`RemoveProject`): everything is checked before anything goes, then its cards and
 * its threads leave through their own deletes (so their sessions, jobs and reports end properly), and
 * its row last. The folder, its branches and the cards' worktree folders are not touched.
 */
export const removeProject = (p: {
  readonly projectId: string;
  readonly keepThreads: boolean;
  readonly board: Pick<BoardServiceShape, "remove">;
  readonly engine: Pick<KanbanEngineShape, "liveRunOf">;
  readonly chat: Pick<ChatServiceShape, "deleteThread" | "moveToProject" | "isIdle">;
}) =>
  Effect.gen(function* () {
    const busy = new ProjectRemoveRefused({ reason: "busy" });
    const cards = yield* Cards.listByProject(p.projectId);
    const threads = yield* Threads.listByProject(p.projectId);
    if (cards.some((c) => p.engine.liveRunOf(c.id) !== undefined) || threads.some((t) => !p.chat.isIdle(t.id))) return yield* Effect.fail(busy);
    // The threads that stay are chosen while their cards still say whose they are.
    const parents = new Set(threads.map((t) => t.parentThreadId));
    const kept = new Set(p.keepThreads ? threads.filter((t) => canLeaveProject(t, parents.has(t.id))).map((t) => t.id) : []);
    let threadsKept = 0;
    for (const id of kept) {
      const moved = yield* p.chat.moveToProject(id, null).pipe(Effect.as(true), Effect.catchTag("ThreadBusy", () => Effect.fail(busy)), Effect.orElseSucceed(() => false));
      // Asked to stay and cannot: the project stays too, rather than the thread being lost with it.
      if (!moved) return yield* Effect.fail(busy);
      threadsKept += 1;
    }
    for (const card of cards) yield* p.board.remove(card.id).pipe(Effect.catchTag("CardBusy", () => Effect.fail(busy)), Effect.catchTag("CardNotFound", () => Effect.void));
    // The ones under others first: a parent's delete would only move them up.
    const rest = threads.filter((t) => !kept.has(t.id)).sort((a, b) => Number(a.parentThreadId === null) - Number(b.parentThreadId === null));
    for (const t of rest) {
      yield* p.chat.deleteThread(t.id).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
        Effect.catchTag("ThreadBusy", () => Effect.fail(busy)),
        Effect.catchTag("ThreadOnActiveCard", () => Effect.fail(busy)),
      );
    }
    yield* Projects.remove(p.projectId);
    return { threadsKept };
  });
