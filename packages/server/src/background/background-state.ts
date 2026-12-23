import {
  type BackgroundPrefs,
  type BackgroundState,
  type Board,
  type NeedsYouItem,
  needsYouCards,
  type RunningCounts,
  type ThreadStatus,
  TRAY_NEEDS_YOU_MAX,
} from "@aftermath/contracts";
import { Cause, Duration, Effect, PubSub, Schedule, type Scope, Stream } from "effect";
import type { NoticeTracker } from "../notify/board-notices-watch.js";

/*
 * AFT-657: what the menu bar item shows and what a quit would stop, told to the desktop main
 * whenever it changes. Cards that need the owner are read off the boards (`needsYouOf`, the one
 * mapping the board and the notifications use); chats wait when their turn does (an approval, a
 * question, a plan).
 */

/** The cards that need the owner on every board, from the boards `watchBoardNotices` reads. It sends no notice. */
export class NeedsYouTracker implements NoticeTracker<never> {
  private readonly projects = new Map<string, ReadonlyArray<NeedsYouItem>>();

  constructor(private readonly onChange: () => void) {}

  observe(board: Board): ReadonlyArray<never> {
    const items = needsYouCards(board.cards, board.autoRounds).map(({ card }) => ({
      title: card.title,
      projectId: board.projectId,
      threadId: card.threadId,
      cardId: card.id,
    }));
    this.projects.set(board.projectId, items);
    this.onChange();
    return [];
  }

  forgetExcept(keep: ReadonlySet<string>): void {
    for (const projectId of [...this.projects.keys()]) {
      if (keep.has(projectId)) continue;
      this.projects.delete(projectId);
      this.onChange();
    }
  }

  items(): ReadonlyArray<NeedsYouItem> {
    return [...this.projects.values()].flat();
  }
}

/** A thread whose turn runs or waits, with whose it is. */
export interface ActiveThread {
  readonly threadId: string;
  readonly status: ThreadStatus;
  readonly projectId: string;
  readonly title: string;
  /** The card it is a chat of. */
  readonly cardId: string | null;
  /** A scheduled task opened it. */
  readonly scheduled: boolean;
}

export interface BackgroundFacts {
  readonly threads: ReadonlyArray<ActiveThread>;
  readonly needsYouCards: ReadonlyArray<NeedsYouItem>;
  readonly cardRuns: number;
  /** Agent slots held by scheduled tasks. */
  readonly taskSlots: number;
  readonly terminals: number;
  readonly merging: boolean;
  readonly jobs: number;
  readonly prefs: BackgroundPrefs;
}

export const buildBackgroundState = (f: BackgroundFacts): BackgroundState => {
  const chats = f.threads.filter((t) => t.cardId === null);
  const scheduled = chats.filter((t) => t.scheduled).length;
  const running: RunningCounts = {
    // The owner may write in a card's chat with no run of the card: that turn counts too.
    cards: Math.max(f.cardRuns, new Set(f.threads.flatMap((t) => (t.cardId === null ? [] : [t.cardId]))).size),
    chats: chats.length - scheduled,
    tasks: Math.max(f.taskSlots, scheduled),
    terminals: f.terminals,
    merges: f.merging ? 1 : 0,
    jobs: f.jobs,
  };
  const items = [...f.needsYouCards];
  for (const t of f.threads) {
    if (t.status !== "awaiting-approval") continue;
    if (items.some((i) => i.threadId === t.threadId || (t.cardId !== null && i.cardId === t.cardId))) continue;
    items.push({ title: t.title, projectId: t.projectId, threadId: t.threadId, cardId: t.cardId });
  }
  return { running, needsYou: items.length, items: items.slice(0, TRAY_NEEDS_YOU_MAX), prefs: f.prefs };
};

/** A burst of changes is read once. */
export const BACKGROUND_COALESCE_MS = 250;
/** Terminals and merges tell no one when they start or end: they are looked at this often. */
export const BACKGROUND_POLL_MS = 2_000;

export interface BackgroundWatchDeps {
  readonly changes: Stream.Stream<unknown>;
  /** What the poll compares: cheap, in memory. */
  readonly polled: () => string;
  readonly read: Effect.Effect<BackgroundState, unknown>;
  readonly post: (state: BackgroundState) => void;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly coalesceMs?: number;
  readonly pollMs?: number;
}

/** Posts the state now and after each change that alters it, until its scope closes. */
export const watchBackgroundState = (deps: BackgroundWatchDeps): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const wake = yield* PubSub.sliding<void>(1);
    const woken = yield* PubSub.subscribe(wake);
    const nudge = PubSub.publish(wake, undefined);
    yield* deps.changes.pipe(Stream.runForEach(() => nudge), Effect.forkScoped);
    let polled = deps.polled();
    yield* Effect.suspend(() => {
      const next = deps.polled();
      if (next === polled) return Effect.void;
      polled = next;
      return nudge;
    }).pipe(Effect.repeat(Schedule.spaced(deps.pollMs ?? BACKGROUND_POLL_MS)), Effect.forkScoped);

    let last = "";
    const pass = deps.read.pipe(
      Effect.map((state) => {
        const encoded = JSON.stringify(state);
        if (encoded === last) return;
        last = encoded;
        deps.post(state);
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : deps.log("background state: read failed"),
      ),
    );
    yield* pass;
    yield* PubSub.take(woken).pipe(
      Effect.andThen(Effect.sleep(Duration.millis(deps.coalesceMs ?? BACKGROUND_COALESCE_MS))),
      Effect.andThen(PubSub.takeUpTo(woken, 1)),
      Effect.andThen(pass),
      Effect.forever,
      Effect.forkScoped,
    );
  });
