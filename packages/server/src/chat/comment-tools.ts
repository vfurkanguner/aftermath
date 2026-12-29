import { COMMENT_ANSWER_TOOL, COMMENT_STATES, commentAnswerMarker, COMMENTS_SERVER_NAME, type TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import { ok, refused, whole, word } from "../panel/tool-input.js";

/*
 * `comment_answer`: the agent's answer to one of the owner's comments on changed lines. The window
 * draws it under that line, from the call's result (contracts `line-comments.ts`); nothing is stored
 * besides the turn's own events.
 */

const TEXT_MAX = 400;
const CHOICE_MAX = 40;
const CHOICES_MAX = 3;

export const COMMENT_TOOL_COPY = {
  badNumber: "comment must be the comment's number in the owner's message, from 1.",
  badState: `state must be one of ${COMMENT_STATES.join(", ")}.`,
  noText: "text is required: what you did, or what you ask.",
  shown: "Shown under the owner's comment.",
} as const;

export const commentToolServer = (): TurnToolServer => ({
  name: COMMENTS_SERVER_NAME,
  tools: [
    {
      name: COMMENT_ANSWER_TOOL,
      description:
        "Answer one of the owner's numbered comments on changed lines (a message that starts \"N comments on the changes\"), right under its line. Use it only for such a message.",
      params: [
        { name: "comment", description: "The comment's number in that message, from 1.", required: true, type: "number" },
        { name: "state", description: "working when you start on it, done when it is fixed, question when only the owner can decide.", required: true, values: [...COMMENT_STATES] },
        { name: "text", description: "done: what you did, in a few plain words. question: the question, in one sentence.", required: false },
        { name: "choices", description: `question: up to ${CHOICES_MAX} short answers to pick from, separated by |.`, required: false },
      ],
      call: (input) => {
        const n = whole(input, "comment", 1);
        const state = COMMENT_STATES.find((s) => s === word(input, "state"));
        const text = (word(input, "text") ?? "").slice(0, TEXT_MAX);
        if (n === undefined) return Effect.succeed(refused(COMMENT_TOOL_COPY.badNumber));
        if (state === undefined) return Effect.succeed(refused(COMMENT_TOOL_COPY.badState));
        if (state !== "working" && text === "") return Effect.succeed(refused(COMMENT_TOOL_COPY.noText));
        const choices = state !== "question" ? [] : (word(input, "choices") ?? "").split("|").map((c) => c.trim().slice(0, CHOICE_MAX)).filter((c) => c !== "").slice(0, CHOICES_MAX);
        return Effect.succeed(ok(`${commentAnswerMarker({ n, state, text, choices })} ${COMMENT_TOOL_COPY.shown}`));
      },
    },
  ],
});
