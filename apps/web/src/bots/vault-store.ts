import type { VaultKey } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "@/data/connection";

/** The owner's keys while something shows them, never what they are; null: not read yet. */
export const useVaultKeys = (): ReadonlyArray<VaultKey> | null => {
  const [keys, setKeys] = useState<ReadonlyArray<VaultKey> | null>(null);
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchVaultKeys({}), (next) => Effect.sync(() => setKeys(next))).pipe(Effect.ignore)), []);
  return keys;
};
