import {
  type AgentId,
  type CardComment,
  type CardCommentAuthor,
  type CardRunKind,
  CARD_COMMENT_MAX,
  COMMENTS_HEADING,
  COMMIT_SHA_PATTERN,
  commentMentions,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { gitBaseEnv } from "../git/env.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import * as CardComments from "../db/card-comments.js";
import * as Cards from "../db/cards.js";
import { fenced } from "./prompt.js";

/*
 * Comments on cards (2026-12-13): the one write path for a person's comment (`AddCardComment`) and
 * an agent's (`board_comment`), and the prompt section a mentioned agent's next run starts with.
 */

/** Why a comment was refused (the tool's text; the RPC maps any to `CardInvalid("comment")`). */
export const COMMENT_EMPTY = "The comment is empty.";
export const COMMENT_TOO_LONG = `The comment is longer than ${CARD_COMMENT_MAX} characters.`;
export const COMMENT_NO_PARENT = "No comment with that id on this card (replyTo).";
export const COMMENT_BAD_COMMIT = "commit must be a git commit id (7 to 40 hex characters).";

export interface CommentInput {
  readonly cardId: string;
  readonly agent: AgentId;
  readonly author: CardCommentAuthor;
  readonly body: string;
  readonly parentId: string | null;
  readonly commitSha: string | null;
  /** The commit's first line (`commitSubjectOf`); null: none or not found. */
  readonly commitSubject: string | null;
  /** The writer is a remote non-owner, or their turn's agent. */
  readonly nonOwner?: boolean;
}

/** The card's agent's name as a mention reads it ("Claude"). */
const AGENT_NAMES: Readonly<Record<AgentId, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" };
export const agentName = (agent: AgentId): string => AGENT_NAMES[agent] ?? agent;

/**
 * Writes the comment (needs the database): a reply answers its top comment (a reply to a reply
 * goes under the same top one). Refused: the reason's text, nothing written.
 */
export type CommentWritten = { readonly refused: string } | { readonly id: string };
const refusal = (refused: string): CommentWritten => ({ refused });

export const addComment = (input: CommentInput) =>
  Effect.gen(function* () {
    const body = input.body.trim();
    if (body === "") return refusal(COMMENT_EMPTY);
    if ([...body].length > CARD_COMMENT_MAX) return refusal(COMMENT_TOO_LONG);
    const sha = input.commitSha?.trim().toLowerCase() ?? "";
    if (sha !== "" && !COMMIT_SHA_PATTERN.test(sha)) return refusal(COMMENT_BAD_COMMIT);
    let parentId: string | null = null;
    if (input.parentId !== null && input.parentId !== "") {
      const parent = yield* CardComments.get(input.cardId, input.parentId);
      if (parent === null) return refusal(COMMENT_NO_PARENT);
      parentId = parent.parentId ?? parent.id;
    }
    const comment: CardComments.NewComment = {
      id: randomUUID(),
      cardId: input.cardId,
      parentId,
      author: input.author,
      body,
      commitSha: sha === "" ? null : sha,
      commitSubject: sha === "" ? null : input.commitSubject,
      mentions: commentMentions(body, agentName(input.agent)),
      at: new Date().toISOString(),
    };
    // A mention goes into the agent's next prompt: from anyone but the owner, that run is sandboxed.
    if ((input.nonOwner === true || input.author.kind === "person") && comment.mentions.length > 0) {
      yield* Cards.keepSandboxed(input.cardId);
    }
    yield* CardComments.insert(comment);
    yield* Cards.touch(input.cardId);
    const done: CommentWritten = { id: comment.id };
    return done;
  });

export { COMMENTS_HEADING };

const whoWrote = (a: CardCommentAuthor): string =>
  a.kind === "owner"
    ? "The owner"
    : a.kind === "person"
      ? a.name
      : a.role === "reviewer"
        ? `The reviewer (${agentName(a.agent)})`
        : `The card's agent (${agentName(a.agent)})`;

/** The prompt section a run starts with for the comments that mention its agent; "" when none. */
export const commentsSection = (comments: ReadonlyArray<CardComment>): string =>
  comments.length === 0
    ? ""
    : [
        COMMENTS_HEADING,
        ...comments.map((c) => `${whoWrote(c.author)}, ${c.at} (comment id ${c.id}):\n${fenced(c.body)}`),
        "Answer on the card with board_comment (replyTo: the comment id) when it asks you something.",
      ].join("\n\n");

/**
 * Whose mentions a run of `kind` takes: a review the reviewer's; the implementer's own runs
 * (first, continue, resume, reply, fix) the agent's; a test-writing or set-up turn none, so it
 * never marks the agent's comments sent before the implementer's next run sees them.
 */
export const mentionTargetFor = (kind: CardRunKind): CardComments.MentionTarget | null =>
  kind === "review" ? "reviewer" : AGENT_MENTION_KINDS.has(kind) ? "agent" : null;
const AGENT_MENTION_KINDS: ReadonlySet<CardRunKind> = new Set(["first", "continue", "resume", "reply", "fix"]);

/** `text`, preceded by `commentsSection` and a blank line when there is one. */
export const withComments = (text: string, comments: ReadonlyArray<CardComment>): string => {
  const section = commentsSection(comments);
  return section === "" ? text : `${section}\n\n${text}`;
};

const SUBJECT_TIMEOUT_MS = 5_000;
const SUBJECT_MAX = 200;

/** `git log -1 --format=%s <sha>` in `cwd`: the commit's first line, or null (no such commit, no git). */
export const gitSubject = (cwd: string, sha: string): Effect.Effect<string | null> =>
  Effect.callback<string | null>((resume) => {
    execFile(
      "git",
      ["log", "-1", "--format=%s", sha, "--"],
      { cwd, env: gitBaseEnv(), timeout: SUBJECT_TIMEOUT_MS, maxBuffer: 16_384 },
      (error, stdout) => {
        const line = error === null ? String(stdout).trim() : "";
        resume(Effect.succeed(line === "" ? null : line.slice(0, SUBJECT_MAX)));
      },
    );
  });

/**
 * The attached commit's first line, read in the card's worktree (else the project's checkout);
 * null when the sha is not a commit id or git cannot find it. Needs the database.
 */
export const commitSubjectOf = (cardId: string, projectId: string, sha: string | null) =>
  Effect.gen(function* () {
    const id = sha?.trim().toLowerCase() ?? "";
    if (!COMMIT_SHA_PATTERN.test(id)) return null;
    const worktree = Option.getOrNull(yield* Worktrees.byCard(cardId));
    const project = worktree === null ? Option.getOrNull(yield* Projects.get(projectId)) : null;
    const cwd = worktree?.path ?? project?.path ?? null;
    return cwd === null ? null : yield* gitSubject(cwd, id);
  });
