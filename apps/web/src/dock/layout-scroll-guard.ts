import type { DockviewApi } from "dockview-react";

/**
 * Coordinates scroll-position preservation across synchronous `dockview-core` DOM reparenting
 * mutations (splits, tab moves, closing splits). With `defaultRenderer="onlyWhenVisible"`,
 * `dockview-core` detaches and re-appends visible group/panel DOM nodes inside a single JS turn,
 * which resets `.turn-scroll.scrollTop` to `0` while React's `visible` state stays `true`.
 */
export interface LayoutScrollParticipant {
  beforeMutate(): void;
  afterMutate(): void;
}

const participants = new Set<LayoutScrollParticipant>();
let mutating = false;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let rafId: number | null = null;

/** True while a dockview layout mutation (and its immediate post-layout settle) is in flight. */
export const isMutatingLayout = (): boolean => mutating;

/** Register a mounted chat scroller to snapshot/restore across dockview layout mutations. */
export const registerLayoutScrollParticipant = (p: LayoutScrollParticipant): (() => void) => {
  participants.add(p);
  return () => {
    participants.delete(p);
  };
};

const clearPendingRelease = (): void => {
  if (releaseTimer !== undefined) {
    clearTimeout(releaseTimer);
    releaseTimer = undefined;
  }
  if (rafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
};

/** Bracket `dockview-core` structural layout mutations so visible chat scrollers keep their scroll position. */
export const installLayoutScrollGuard = (api: DockviewApi): (() => void) => {
  const onWill = api.onWillMutateLayout(() => {
    clearPendingRelease();
    mutating = true;
    for (const p of participants) p.beforeMutate();
  });
  const onDid = api.onDidMutateLayout(() => {
    for (const p of participants) p.afterMutate();
    const finish = (): void => {
      for (const p of participants) p.afterMutate();
      releaseTimer = setTimeout(() => {
        releaseTimer = undefined;
        mutating = false;
      }, 40);
    };
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        finish();
      });
    } else {
      finish();
    }
  });
  return () => {
    onWill.dispose();
    onDid.dispose();
    clearPendingRelease();
    mutating = false;
  };
};
