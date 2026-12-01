import { REMOTE_NONCE_TTL_MS } from "@aftermath/contracts";

/*
 * Nonces of accepted signed requests (remote-access spec: "the nonce is unseen in the last 60 s,
 * using an in-memory set with expiry"). Keyed per device, so one device's nonce never blocks
 * another's. Only requests that passed every other check are recorded, so an unpaired peer cannot
 * fill it. Expired entries are swept as new ones arrive, oldest first (insertion order is expiry
 * order because the TTL is fixed).
 */

export interface NonceCache {
  /** True when `nonce` was recorded for `deviceId` at most the TTL ago (boundary included). */
  readonly seen: (deviceId: string, nonce: string, now: number) => boolean;
  /** Records `nonce` for `deviceId` as of `now`. */
  readonly record: (deviceId: string, nonce: string, now: number) => void;
  readonly size: () => number;
}

const keyOf = (deviceId: string, nonce: string): string => `${deviceId}\n${nonce}`;

export const makeNonceCache = (ttlMs: number = REMOTE_NONCE_TTL_MS): NonceCache => {
  const expiresAt = new Map<string, number>();
  const sweep = (now: number): void => {
    for (const [key, at] of expiresAt) {
      if (at >= now) break;
      expiresAt.delete(key);
    }
  };
  return {
    seen: (deviceId, nonce, now) => {
      const at = expiresAt.get(keyOf(deviceId, nonce));
      // Inclusive: a request accepted at `a` with `ts ≤ a + skew` can be replayed only while
      // `now ≤ ts + skew ≤ a + TTL`, so the entry must still count at exactly `a + TTL`.
      return at !== undefined && at >= now;
    },
    record: (deviceId, nonce, now) => {
      sweep(now);
      const key = keyOf(deviceId, nonce);
      // Re-inserting moves the key to the end, keeping insertion order = expiry order.
      expiresAt.delete(key);
      expiresAt.set(key, now + ttlMs);
    },
    size: () => expiresAt.size,
  };
};
