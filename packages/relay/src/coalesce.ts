import { RELAY_COALESCE_MAX_BYTES, RELAY_COALESCE_MS } from "./protocol.ts";

/*
 * Frame coalescing for the relay's senders (the Mac and the devices). The relayed bytes are one
 * Noise stream with its own length-prefixed frames, so WebSocket message boundaries carry no
 * meaning: frames written within `delayMs` of the first go out as one message. A Durable Object
 * bills every incoming message, and an agent streaming tokens writes many tiny frames; batching
 * them over 40 ms costs at most that much latency and cuts the message count by an order of
 * magnitude. A batch that reaches `maxBytes` goes at once; a chunk larger than that is split.
 */

export interface CoalescerOptions {
  readonly delayMs?: number;
  readonly maxBytes?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface Coalescer {
  push(chunk: Uint8Array): void;
  /** Sends what is waiting now (before a close). */
  flush(): void;
  /** Drops what is waiting and stops the timer. */
  stop(): void;
  readonly pending: number;
}

export const makeCoalescer = (send: (batch: Uint8Array) => void, o: CoalescerOptions = {}): Coalescer => {
  const delayMs = o.delayMs ?? RELAY_COALESCE_MS;
  const maxBytes = o.maxBytes ?? RELAY_COALESCE_MAX_BYTES;
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let parts: Uint8Array[] = [];
  let size = 0;
  let timer: unknown = undefined;
  let stopped = false;

  const flush = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    if (size === 0) return;
    const batch = parts.length === 1 ? parts[0]! : new Uint8Array(size);
    if (parts.length > 1) {
      let at = 0;
      for (const p of parts) {
        batch.set(p, at);
        at += p.byteLength;
      }
    }
    parts = [];
    size = 0;
    send(batch);
  };

  const push = (chunk: Uint8Array) => {
    if (stopped || chunk.byteLength === 0) return;
    for (let at = 0; at < chunk.byteLength; ) {
      const room = maxBytes - size;
      const piece = chunk.subarray(at, at + room);
      // A copy: the caller may reuse its buffer once `push` returns.
      parts.push(piece.slice());
      size += piece.byteLength;
      at += piece.byteLength;
      if (size >= maxBytes) flush();
    }
    if (size > 0 && timer === undefined) timer = setTimer(flush, delayMs);
  };

  return {
    push,
    flush,
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      parts = [];
      size = 0;
    },
    get pending() {
      return size;
    },
  };
};
