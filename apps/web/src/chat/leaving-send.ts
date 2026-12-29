import { isWorkingThere, send, sendThere } from "@/data/store";
import { leavingOf, markLeaving, removeLeaving } from "./leaving";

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
