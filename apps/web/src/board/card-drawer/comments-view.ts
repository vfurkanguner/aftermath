import type { AgentId, CardComment, CardCommentAuthor } from "@aftermath/contracts";

/*
 * Comments on cards (UI v2, Goal 4): what the Comments tab draws, as plain data. Threads (a top
 * comment and its replies), who wrote a comment and their role tag, the @mention being typed and
 * the people and agents it can name, and a body split into text and mentions.
 */

export const AGENT_NAME: Readonly<Record<AgentId, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" };

export interface CommentThread {
  readonly comment: CardComment;
  readonly replies: ReadonlyArray<CardComment>;
}

/** Top comments in order, each with its replies in order; a reply whose top comment is gone stands alone. */
export const commentThreads = (comments: ReadonlyArray<CardComment>): ReadonlyArray<CommentThread> => {
  const tops = new Set(comments.filter((c) => c.parentId === null).map((c) => c.id));
  const replies = new Map<string, CardComment[]>();
  for (const c of comments) {
    if (c.parentId === null || !tops.has(c.parentId)) continue;
    const list = replies.get(c.parentId) ?? [];
    list.push(c);
    replies.set(c.parentId, list);
  }
  return comments
    .filter((c) => c.parentId === null || !tops.has(c.parentId))
    .map((comment) => ({ comment, replies: replies.get(comment.id) ?? [] }));
};

export interface AuthorView {
  /** The name shown in bold. */
  readonly name: string;
  /** The chips beside it (["Agent", "for Furkan"], ["Reviewer"]); empty: a person. */
  readonly tags: ReadonlyArray<string>;
  /** An agent's logo; null: a person (their avatar). */
  readonly agent: AgentId | null;
  /** Whose avatar sits on the agent's logo, or the person's own. */
  readonly person: string;
}

/** Who wrote it, as the row reads: an agent with its owner's name, or a person. */
export const authorView = (a: CardCommentAuthor, ownerName: string): AuthorView => {
  if (a.kind === "agent") {
    return {
      name: AGENT_NAME[a.agent] ?? a.agent,
      tags: a.role === "reviewer" ? ["Reviewer"] : ["Agent", `for ${ownerName}`],
      agent: a.agent,
      person: ownerName,
    };
  }
  const name = a.kind === "person" ? a.name : ownerName;
  return { name, tags: [], agent: null, person: name };
};

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The header's count: "4 · 2 people, 2 agents" (each person and each agent role once). */
export const commentsSummary = (comments: ReadonlyArray<CardComment>): string => {
  const people = new Set<string>();
  const agents = new Set<string>();
  for (const c of comments) {
    const a = c.author;
    if (a.kind === "agent") agents.add(`${a.agent}:${a.role}`);
    else people.add(a.kind === "person" ? `person:${a.name}` : "owner");
  }
  const who = [
    ...(people.size > 0 ? [plural(people.size, "person", "people")] : []),
    ...(agents.size > 0 ? [plural(agents.size, "agent", "agents")] : []),
  ];
  return who.length === 0 ? String(comments.length) : `${comments.length} · ${who.join(", ")}`;
};

export interface MentionOption {
  /** What the composer inserts after the `@`. */
  readonly handle: string;
  readonly label: string;
  /** "Agent", "Reviewer", "Person". */
  readonly kind: "agent" | "reviewer" | "person";
}

/**
 * The people and agents a comment can mention: the card's agent, its reviewer, the owner, and
 * every person who commented on the card. A handle has no spaces (`@Veyis_Furkan`).
 */
export const mentionOptions = (
  agent: AgentId,
  ownerName: string,
  comments: ReadonlyArray<CardComment>,
): ReadonlyArray<MentionOption> => {
  const agentName = AGENT_NAME[agent] ?? agent;
  const options: MentionOption[] = [
    { handle: agentName, label: agentName, kind: "agent" },
    { handle: "reviewer", label: "Reviewer", kind: "reviewer" },
  ];
  const people = [ownerName, ...comments.flatMap((c) => (c.author.kind === "person" ? [c.author.name] : []))];
  for (const name of people) {
    const handle = name.trim().replace(/\s+/g, "_");
    if (handle === "" || options.some((o) => o.handle.toLowerCase() === handle.toLowerCase())) continue;
    options.push({ handle, label: name.trim(), kind: "person" });
  }
  return options;
};

export interface MentionQuery {
  /** Where the `@` is. */
  readonly start: number;
  /** What follows it up to the caret. */
  readonly query: string;
}

/** The `@word` the caret is in (an `@` at the start or after a space), or null. */
export const mentionAt = (text: string, caret: number): MentionQuery | null => {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([\p{L}\p{N}_.-]*)$/u.exec(before);
  if (m === null) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
};

/** The options whose handle or label starts with the query (case-insensitive). */
export const matchMentions = (options: ReadonlyArray<MentionOption>, query: string): ReadonlyArray<MentionOption> => {
  const q = query.toLowerCase();
  return options.filter((o) => o.handle.toLowerCase().startsWith(q) || o.label.toLowerCase().startsWith(q));
};

/** `text` with the `@query` at `at` replaced by `@handle ` and where the caret goes after it. */
export const insertMention = (text: string, at: MentionQuery, handle: string): { readonly text: string; readonly caret: number } => {
  const end = at.start + 1 + at.query.length;
  const inserted = `@${handle} `;
  return { text: `${text.slice(0, at.start)}${inserted}${text.slice(end)}`, caret: at.start + inserted.length };
};

export type BodyPart = { readonly text: string; readonly mention: boolean };

/** The body split into plain text and `@mentions` (drawn highlighted); an email's `@` stays text. */
export const bodyParts = (body: string): ReadonlyArray<BodyPart> => {
  const parts: BodyPart[] = [];
  let last = 0;
  for (const m of body.matchAll(/(^|[^\p{L}\p{N}_.])(@[\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu)) {
    const start = (m.index ?? 0) + (m[1] ?? "").length;
    if (start > last) parts.push({ text: body.slice(last, start), mention: false });
    parts.push({ text: m[2] ?? "", mention: true });
    last = start + (m[2] ?? "").length;
  }
  if (last < body.length) parts.push({ text: body.slice(last), mention: false });
  return parts;
};

/** A commit's short id. */
export const shortSha = (sha: string): string => sha.slice(0, 7);
