import { type ComponentType, type FunctionComponent, useEffect, useState } from "react";

/**
 * Loads a secondary panel or modal body on first mount using a plain dynamic import instead of
 * `React.lazy` + `<Suspense>`, avoiding React 19's ~300 ms Suspense reveal throttle while still
 * splitting the chunk out of the initial boot bundle (matches `board-panel.tsx` and `scm-panel.tsx`).
 */
export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): FunctionComponent<P> {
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

  return function LazyComponent(props: P) {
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
  };
}
