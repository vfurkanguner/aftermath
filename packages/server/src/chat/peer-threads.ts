import { PEER_ASKED_ANSWER_MAX, PEER_ASKED_QUESTION_MAX, PEER_ASKED_REASON_MAX, type PeerAsked } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { after, lastTurnOf, latestWords } from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { handoffTurnsFromEvents } from "./handoff.js";
import type { ThreadHub } from "./hub.js";
import type { PeerAnswered, PeerThreadSnapshot } from "./peer-consult.js";

/** The project's chats `peer_list` and `peer_ask` see, newest activity first: not the hidden or archived ones. */
export const listPeerThreads = (projectId: string, isRunning: (threadId: string) => boolean) =>
  Effect.gen(function* () {
    const [project, rows, worktrees] = yield* Effect.all([
      Projects.get(projectId),
      Threads.listByProject(projectId),
      Worktrees.listNotRemoved(projectId),
    ]);
    const projectPath = Option.isSome(project) ? project.value.path : "";
    const byThread = new Map<string, (typeof worktrees)[number]>();
    for (const w of worktrees) {
      if (w.threadId !== null && w.state === "active") byThread.set(w.threadId, w);
    }
    // An archived chat reads as hidden (`Threads.toRow`).
    return rows
      .filter((r) => r.hidden !== true)
      .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0))
      .map((r): PeerThreadSnapshot => {
        const worktree = byThread.get(r.id);
        return {
          id: r.id,
          projectId: r.projectId,
          title: r.title,
          agent: r.agent,
          model: r.model,
          cwd: worktree?.path ?? projectPath,
          branch: worktree?.branch ?? null,
          running: isRunning(r.id),
          isCard: worktree?.cardId !== null && worktree?.cardId !== undefined,
          updatedAt: r.updatedAt,
        };
      });
  });

/** Turns read for a preview: the newest may have no words of its own yet. */
const PREVIEW_TURNS = 3;
const PAGE = 5_000;

/** Events that hold the thread's newest exchange. All of them only when its last turns do not tell: none has words, or an edit took back turns from before them. */
export const latestPeerEvents = (threadId: string) =>
  Effect.gen(function* () {
    const words = yield* latestWords(threadId, PREVIEW_TURNS);
    const turnIds = new Set(words.map((e) => e.turnId));
    const rewindsFurther = words.some((e) => e.body.type === "turns-rewound" && !turnIds.has(e.body.fromTurnId));
    if (!rewindsFurther && handoffTurnsFromEvents(words).length > 0) return words;
    const all: Array<(typeof words)[number]> = [];
    for (let at = 0; ; ) {
      const page = yield* after(threadId, at, PAGE);
      all.push(...page);
      if (page.length < PAGE) return all;
      at = page[page.length - 1]!.seq;
    }
  });

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/**
 * Leaves a note in the chat that was asked about (`peer-asked`), under its last turn, running or
 * not: only a stored event, so no turn, queue, place in the list or unread mark changes. A chat
 * with no turn yet gets none.
 */
export const notePeerAsked = (hub: ThreadHub["Service"], fromThreadId: string, p: PeerAnswered) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const from = yield* Threads.get(fromThreadId);
    if (Option.isNone(from)) return;
    const body: PeerAsked = {
      type: "peer-asked",
      threadId: fromThreadId,
      title: from.value.title,
      agent: from.value.agent,
      question: clip(p.question, PEER_ASKED_QUESTION_MAX),
      answer: clip(p.answer, PEER_ASKED_ANSWER_MAX),
      answeredBy: p.answeredBy,
      ...(p.incomplete === null ? {} : { incomplete: clip(p.incomplete, PEER_ASKED_REASON_MAX) }),
    };
    // Under the thread's write lock: the turn that is last when the note is written.
    yield* hub.serialize(p.threadId, (append) =>
      lastTurnOf(p.threadId).pipe(
        Effect.provideContext(db),
        Effect.flatMap((last) => (last === null ? Effect.void : Effect.asVoid(append(last.turnId, body)))),
      ),
    );
  });
