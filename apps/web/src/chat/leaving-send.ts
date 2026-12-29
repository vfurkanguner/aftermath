import { getThreadMeta, isWorkingThere, send, sendThere } from "@/data/store";
import { turnCount } from "@/data/use-thread";
import { announceMessageSent } from "./sent-signal";
import { addLeaving, leavingOf, markLeaving, removeLeaving } from "./leaving";

/** Sent, but the thread's copy here never showed it (the host dropped it as said before): it goes. */
const LANDS_MS = 30_000;
const REFUSED_FILE = "A file was not accepted.";
const NOT_SENT = "Something went wrong.";

/**
 * Sends one that shows in the chat, first or again: to where the thread works now. One that does not get
 * there says why, and stays. `refused`: a file was.
 */
export const sendLeaving = async (threadId: string, id: string): Promise<"sent" | "failed" | "refused"> => {
  const message = leavingOf(threadId).find((m) => m.id === id);
  if (message === undefined) return "sent";
  if (message.failed !== undefined) markLeaving(threadId, id, undefined);
  const files = message.attachments.map((a) => a.id);
  const sent = isWorkingThere(threadId)
    ? await sendThere(threadId, message.text, files, { key: id })
    : (await send(threadId, message.text, files))
      ? { ok: true as const }
      : { ok: false as const, reason: NOT_SENT };
  if (sent.ok) {
    setTimeout(() => removeLeaving(threadId, [id]), LANDS_MS);
    return "sent";
  }
  markLeaving(threadId, id, { reason: sent.reason ?? REFUSED_FILE });
  return sent.reason === null ? "refused" : "failed";
};

/** Words alone, from a button in the chat, to an idle thread on another machine: seen at once. */
export const sayThere = (threadId: string, text: string): Promise<unknown> => {
  const queue = getThreadMeta(threadId)?.queue ?? [];
  const id = addLeaving(threadId, { text, attachments: [], queued: false, turnsBefore: turnCount(threadId), queueBefore: queue.map((q) => q.id), sameBefore: queue.filter((q) => q.text === text).length });
  announceMessageSent(threadId);
  return sendLeaving(threadId, id);
};
