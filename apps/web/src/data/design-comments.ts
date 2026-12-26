import type { DesignComments } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "./connection";

/** A design's comments and who follows them, live; null until they are read (and without an id). */
export const useDesignComments = (id: string | undefined): DesignComments | null => {
  const [held, setHeld] = useState<{ readonly id: string; readonly value: DesignComments } | null>(null);
  useEffect(() => {
    if (id === undefined) return;
    return onConnected((client) =>
      Stream.runForEach(client.WatchDesignComments({ id }), (value) => Effect.sync(() => setHeld({ id, value }))).pipe(Effect.ignore),
    );
  }, [id]);
  return held !== null && held.id === id ? held.value : null;
};
