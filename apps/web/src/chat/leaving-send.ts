import { getThreadMeta, isWorkingThere, send, type SendHold, sendThere, takeBackThere } from "@/data/store";
import { pushNoticeToast } from "@/board/toast-store";
import { turnCount } from "@/data/use-thread";
import { announceMessageSent } from "./sent-signal";
import { addLeaving, leavingOf, markLeaving, removeLeaving } from "./leaving";

/** Sent, but the thread's copy here never showed it (the host dropped it as said before): it goes. */
const LANDS_MS = 30_000;
const REFUSED_FILE = "A file was not accepted.";
const NOT_SENT = "Something went wrong.";
const TAKEN_BACK = "It was taken back.";
const TOO_LATE = "That message was already sent.";

/** Those on their way, by id. */
const holds = new Map<string, SendHold>();

/**
 * Sends one that shows in the chat, first or again: to where the thread works now. One that does not get
 * there says why, and stays. `refused`: a file was.
 */
export const sendLeaving = async (threadId: string, id: string): Promise<"sent" | "failed" | "refused"> => {
  const message = leavingOf(threadId).find((m) => m.id === id);
  if (message === undefined) return "sent";
  if (message.failed !== undefined) markLeaving(threadId, id, undefined);
  const files = message.attachments.map((a) => a.id);
  const hold: SendHold = { begun: false };
  holds.set(id, hold);
  const sent = isWorkingThere(threadId)
    ? await sendThere(threadId, message.text, files, { key: id, hold })
    : (await send(threadId, message.text, files))
      ? { ok: true as const }
      : { ok: false as const, reason: NOT_SENT };
  // Edit or Remove said what becomes of it.
  const taken = await hold.taken;
  if (holds.get(id) === hold) holds.delete(id);
  if (taken === true) return "sent";
  if (sent.ok) {
    setTimeout(() => removeLeaving(threadId, [id]), LANDS_MS);
    return "sent";
  }
  markLeaving(threadId, id, { reason: sent.reason ?? REFUSED_FILE });
  return sent.reason === null ? "refused" : "failed";
};

/** Takes back one that waits for its machine: gone, or in the composer again (`edit`). */
export const takeBack = async (threadId: string, id: string, edit: boolean): Promise<void> => {
  const hold = holds.get(id);
  if (hold !== undefined) hold.taken ??= hold.begun ? takeBackThere(id) : Promise.resolve(true);
  if ((await hold?.taken) !== true) {
    // It went meanwhile: it can be asked again while it is still on its way.
    if (hold !== undefined) hold.taken = undefined;
    if (leavingOf(threadId).some((m) => m.id === id)) pushNoticeToast(TOO_LATE);
    return;
  }
  if (edit) markLeaving(threadId, id, { reason: TAKEN_BACK, edit: true });
  else removeLeaving(threadId, [id]);
};

/**
 * Words alone, from a button in the chat, to an idle thread. To another machine they go as from the
 * composer: in the chat at once, with the agent at work, or its machine waking, under them.
 */
export const say = (threadId: string, text: string): Promise<unknown> => {
  if (!isWorkingThere(threadId)) return send(threadId, text);
  const queue = getThreadMeta(threadId)?.queue ?? [];
  const id = addLeaving(threadId, { text, attachments: [], queued: false, turnsBefore: turnCount(threadId), queueBefore: queue.map((q) => q.id), sameBefore: queue.filter((q) => q.text === text).length });
  announceMessageSent(threadId);
  return sendLeaving(threadId, id);
};
