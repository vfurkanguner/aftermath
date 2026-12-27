import { Effect, Option } from "effect";
import { after, latestWords } from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { handoffTurnsFromEvents } from "./handoff.js";
import type { PeerThreadSnapshot } from "./peer-consult.js";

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
