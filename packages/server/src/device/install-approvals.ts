/*
 * Task 5b fix round 3: one resolved path for the owner's approval and the install. The approval
 * gate records the build path it showed the owner when a sandboxed chat's `device_install_app`
 * is approved; the tool takes that record and installs only when the build still resolves to the
 * same real path (an agent that swaps a symlink between the ask and the run is refused).
 * In memory: an approval lives only as long as the call it was asked for.
 */

const approved = new Map<string, string>();
const keyOf = (threadId: string, rawPath: string): string => `${threadId}\u0000${rawPath}`;

/** The gate: the owner approved installing `rawPath` (shown as `resolved`) in `threadId`. */
export const recordApprovedInstall = (threadId: string, rawPath: string, resolved: string): void => {
  approved.set(keyOf(threadId, rawPath), resolved);
};

/**
 * Round 4 (deferred minor): the gate, when `threadId`'s turn closes (`cancelAll`): an approval whose
 * call never ran (denied by the SDK, interrupted, the turn failed) does not outlive its turn.
 */
export const clearApprovedInstalls = (threadId: string): void => {
  const prefix = `${threadId}\u0000`;
  for (const key of [...approved.keys()]) if (key.startsWith(prefix)) approved.delete(key);
};

/** The tool: the path the owner approved for this call (removed: one approval, one install), or undefined. */
export const takeApprovedInstall = (threadId: string, rawPath: string): string | undefined => {
  const key = keyOf(threadId, rawPath);
  const resolved = approved.get(key);
  approved.delete(key);
  return resolved;
};
