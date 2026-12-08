import type { McpPair, McpPairInput } from "@aftermath/contracts";

/**
 * One env var or header row of the MCP server form. `storedKey` is the key a secret value is stored
 * under on the server (the Keychain's copy), fixed when the form opens: toggling Secret or editing
 * the key never forgets it, so re-ticking Secret, or renaming a key back, finds the stored value.
 */
export interface PairDraft {
  readonly key: string;
  readonly value: string;
  readonly secret: boolean;
  readonly storedKey?: string | undefined;
}

export const newPairDraft = (): PairDraft => ({ key: "", value: "", secret: true });

export const pairDrafts = (pairs: ReadonlyArray<McpPair>): PairDraft[] =>
  pairs.map((p) => ({ key: p.key, value: p.value ?? "", secret: p.secret, storedKey: p.secret && p.set ? p.key : undefined }));

/** Whether a value is stored for this row as it reads now: still a secret, under the same key. */
export const isStored = (p: PairDraft): boolean => p.secret && p.storedKey !== undefined && p.key.trim() === p.storedKey;

/** A stored secret left empty is kept (no `value`); anything typed is sent once. */
export const pairInputs = (pairs: ReadonlyArray<PairDraft>): McpPairInput[] =>
  pairs
    .filter((p) => p.key.trim() !== "")
    .map((p) => {
      const key = p.key.trim();
      if (p.secret && p.value === "" && isStored(p)) return { key, secret: true };
      return { key, secret: p.secret, value: p.value };
    });
