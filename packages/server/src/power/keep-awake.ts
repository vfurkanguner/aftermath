import type { KeepAwakeMode, SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Schedule, Stream } from "effect";

/*
 * When to keep the Mac from idle-sleeping (Settings › Power). The desktop main holds the
 * blocker; this decides, from the setting and whether work is going (a turn running or waiting
 * on the owner, a card run), and tells it with `keep-awake`. Work that stops lets the Mac sleep
 * only after a grace, so the gap between a turn and the next (a queued message, a card moving on)
 * does not put it to sleep. The decision is also published with the settings for the sidebar.
 */

/** How long the Mac stays awake after the last work ended (while working only). */
export const KEEP_AWAKE_GRACE_MS = 120_000;
/** Card runs (a test suite) do not always change a thread's status: they are looked at this often too. */
export const KEEP_AWAKE_POLL_MS = 30_000;

/** Whether the Mac should be kept awake now, before the grace. */
export const wantsAwake = (mode: KeepAwakeMode, working: boolean): boolean =>
  mode === "always" || (mode === "while-working" && working);

export interface KeepAwakeDeps {
  /** The setting, read on every decision. */
  readonly mode: () => KeepAwakeMode;
  /** Whether a turn or a card run is going now. */
  readonly working: () => boolean;
  /** Fires when either may have changed (a workspace or settings change). */
  readonly changes: Stream.Stream<unknown>;
  readonly post: (message: SERVER_TO_SHELL) => void;
  /** The decision as the sidebar shows it. */
  readonly publish: (on: boolean) => Effect.Effect<void>;
  readonly graceMs?: number;
  readonly pollMs?: number;
}

/** Runs until its scope closes, which lets the Mac sleep again. */
export const keepAwakeLoop = (deps: KeepAwakeDeps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const graceMs = deps.graceMs ?? KEEP_AWAKE_GRACE_MS;
    let on = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const set = (next: boolean) =>
      Effect.suspend(() => {
        if (next === on) return Effect.void;
        on = next;
        deps.post({ type: "keep-awake", on });
        return deps.publish(on);
      });
    const evaluate = Effect.suspend(() => {
      const mode = deps.mode();
      if (wantsAwake(mode, deps.working())) {
        clearTimeout(grace);
        grace = undefined;
        return set(true);
      }
      // Off, or Always turned off: at once. Work that just ended: after the grace.
      if (mode !== "while-working") {
        clearTimeout(grace);
        grace = undefined;
        return set(false);
      }
      if (on && grace === undefined) {
        grace = setTimeout(() => {
          grace = undefined;
          // Still nothing to do once the grace is up.
          if (!wantsAwake(deps.mode(), deps.working())) Effect.runFork(set(false));
        }, graceMs);
      }
      return Effect.void;
    });
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        clearTimeout(grace);
        return set(false);
      }),
    );
    const poll = Stream.fromSchedule(Schedule.spaced(deps.pollMs ?? KEEP_AWAKE_POLL_MS));
    yield* Stream.merge(deps.changes, poll).pipe(Stream.runForEach(() => evaluate));
  }).pipe(Effect.scoped);
