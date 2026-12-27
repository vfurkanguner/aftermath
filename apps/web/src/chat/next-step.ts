import type { EndedJob } from "@aftermath/contracts";
import type { PartView, TurnView } from "@/data/thread-view";

type Turn = Pick<TurnView, "state" | "parts" | "userText" | "userAttachments">;

const FAILED: ReadonlySet<EndedJob["state"]> = new Set(["failed", "died", "cut"]);

/** A question mark that ends a sentence: not one inside an address (`?id=3`). */
const ASKS = /[?？؟][*_)"'”’»\]]*(\s|$)/;
const FENCE = /^\s*(```|~~~)/;

/** A list or a table: the choices under the question they belong to. */
const CHOICES = /^\s*([-*+•]|\d+[.)]|[a-zA-Z][.)]|\|)\s?/;

/** Whether a reply leaves the owner with a question: its last paragraph, before any choices listed under it, asks one. Code never does. */
export const asksOwner = (reply: string): boolean => {
  const prose: string[] = [];
  let fenced = false;
  for (const line of reply.split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced) prose.push(line);
  }
  const paragraphs = prose.join("\n").replace(/`[^`\n]*`/g, "").trim().split(/\n\s*\n/);
  // From the end: a list that asks something itself counts, one that doesn't leaves it to what is above.
  for (const paragraph of paragraphs.reverse()) {
    if (ASKS.test(paragraph)) return true;
    if (!CHOICES.test(paragraph)) return false;
  }
  return false;
};

/** The most of a suggested reply a button reads. */
const REPLY_MAX = 60;

/** A suggested reply as its button reads it: cut at a word, with "…", when it is long. */
export const shortReply = (text: string): string => {
  if (text.length <= REPLY_MAX) return text;
  const cut = text.slice(0, REPLY_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > REPLY_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
};

/**
 * What the thread's end is about, for the buttons under it; null: nothing to offer.
 *
 * - `question`: the agent's last words ask the owner something.
 * - `job`: a background job failed, and the agent only said so. Once it looked into it (any step
 *   after the job ended) its reply has moved on: "Find out why" would ask for what was just done.
 *
 * The job is the last one to end, in the last turn, or in the one before when the last is the
 * agent's own report on it (no message of the owner's since).
 */
export type ThreadEnd = { readonly about: "question" } | { readonly about: "job"; readonly job: EndedJob; readonly lookedInto: boolean };

export const threadEnd = (turns: ReadonlyArray<Turn>): ThreadEnd | null => {
  const last = turns.at(-1);
  if (last === undefined || last.state === "running" || last.state === "failed") return null;
  const reply = last.parts.findLast((p) => p.kind === "text" && p.parent === undefined && p.text.trim() !== "");
  if (last.state === "completed" && reply?.kind === "text" && asksOwner(reply.text)) return { about: "question" };
  const report = last.userText === "" && last.userAttachments.length === 0;
  const parts: ReadonlyArray<PartView> = report ? [...(turns.at(-2)?.parts ?? []), ...last.parts] : last.parts;
  const at = parts.findLastIndex((p) => p.kind === "notice" && p.job !== undefined);
  const notice = parts[at];
  const job = notice?.kind === "notice" ? notice.job : undefined;
  if (job === undefined || !FAILED.has(job.state)) return null;
  return { about: "job", job, lookedInto: parts.slice(at + 1).some((p) => p.kind === "tool") };
};
