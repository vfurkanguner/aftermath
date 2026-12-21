import { type ComponentType, type FunctionComponent, useEffect, useState } from "react";

export type LazyComponent<P extends object> = FunctionComponent<P> & {
  /** Begins loading the chunk ahead of mount (idempotent, swallows errors so later mounts retry). */
  preload: () => void;
};

/**
 * Loads a secondary panel or modal body on first mount using a plain dynamic import instead of
 * `React.lazy` + `<Suspense>`, avoiding React 19's ~300 ms Suspense reveal throttle while still
 * splitting the chunk out of the initial boot bundle (matches `board-panel.tsx` and `scm-panel.tsx`).
 */
export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): LazyComponent<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const ensureLoaded = (): Promise<ComponentType<P>> => {
    pending ??= load().then(
      (comp) => {
        loaded = comp;
        return comp;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };

  const Lazy = function LazyComponent(props: P) {
    const [Comp, setComp] = useState<ComponentType<P> | null>(() => loaded);
    useEffect(() => {
      if (Comp !== null) return;
      let alive = true;
      void ensureLoaded().then(
        (c) => {
          if (alive) setComp(() => c);
        },
        () => {
          // Leave null; next mount retries because `pending` was cleared.
        },
      );
      return () => {
        alive = false;
      };
    }, [Comp]);
    return Comp === null ? null : <Comp {...props} />;
  } as LazyComponent<P>;

  Lazy.preload = () => {
    if (loaded === null) void ensureLoaded().catch(() => undefined);
  };

  return Lazy;
}
