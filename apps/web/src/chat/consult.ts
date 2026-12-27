import { AGENT_CONSULT_TOOL, AgentId, CONSULT_SERVER_NAME, PEER_ASK_TOOL } from "@aftermath/contracts";
import type { PartView } from "@/data/thread-view";
import { stringField, type ToolPart } from "./steps";

/*
 * One agent asking another (the `aftermath-consult` tools): whom, what, and what came back. The
 * answer is another agent's words: shown as text, never acted on.
 */

const AGENT_CONSULT = `mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`;
const PEER_ASK = `mcp__${CONSULT_SERVER_NAME}__${PEER_ASK_TOOL}`;

export const isConsultTool = (name: string): boolean => name === AGENT_CONSULT || name === PEER_ASK;
export const isConsultPart = (part: PartView): part is ToolPart => part.kind === "tool" && isConsultTool(part.name);

/** Why there is no answer: it took too long, the owner did not allow it, or anything else. */
export type ConsultFailure = "late" | "denied" | "failed";

export interface Consult {
  /** Who is asked; null while the agent left the choice open, or a thread is asked (its own agent answers). */
  readonly agent: AgentId | null;
  /** The thread asked, for a question about its work. */
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly question: string;
  readonly state: "asking" | "answered" | ConsultFailure;
  readonly answer: string | null;
  /** The answer stopped before its end. */
  readonly partial: boolean;
  readonly model: string | null;
  readonly durationMs: number | null;
}

const AGENTS: ReadonlySet<string> = new Set(AgentId.literals);
const agentOf = (value: string | null | undefined): AgentId | null => (value != null && AGENTS.has(value) ? (value as AgentId) : null);

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

/** A result as some agents pass it on: the MCP content list around the text. */
const resultText = (output: string): string => {
  const parsed = parse(output);
  const list = Array.isArray(parsed) ? parsed : record(parsed)?.["content"];
  if (!Array.isArray(list)) return output;
  const texts = list.flatMap((c) => str(record(c)?.["text"]) ?? []);
  return texts.length === 0 ? output : texts.join("\n");
};

const unescaped = (s: string): string => s.replace(/\\(["\\/nt])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));

/** A long reply cut short on the way (a chat drawn from its kept tail) no longer parses: its answer up to the cut. */
const cutReply = (text: string): { answer: string; provider: string | undefined } | null => {
  // As it is, or still inside the content list that carried it.
  for (const t of [text, unescaped(text)]) {
    const answer = /"answer"\s*:\s*"((?:[^"\\]|\\.)+)/s.exec(t)?.[1];
    if (answer !== undefined) return { answer: unescaped(answer), provider: /"provider"\s*:\s*"(\w+)"/.exec(t)?.[1] };
  }
  return null;
};

const failureOf = (text: string): ConsultFailure => (/timed out/i.test(text) ? "late" : /denied|not allowed|rejected/i.test(text) ? "denied" : "failed");

/** What a consult call says; null for any other call. */
export const consultOf = (part: Pick<ToolPart, "name" | "input" | "output" | "isError">): Consult | null => {
  if (!isConsultTool(part.name)) return null;
  const base = {
    agent: agentOf(stringField(part, "agent")?.toLowerCase()),
    threadId: part.name === PEER_ASK ? (stringField(part, "threadId") ?? null) : null,
    threadTitle: null,
    question: stringField(part, "question") ?? "",
    answer: null,
    partial: false,
    model: null,
    durationMs: null,
  };
  if (part.output === null) return { ...base, state: "asking" };
  const text = resultText(part.output);
  const said = record(parse(text));
  const answer = str(said?.["answer"]);
  const cut = said === null && !part.isError ? cutReply(text) : null;
  if (cut !== null) return { ...base, agent: agentOf(cut.provider) ?? base.agent, state: "answered", answer: cut.answer, partial: true };
  if (part.isError || said === null || answer === null) return { ...base, state: failureOf(text), answer: str(text) };
  return {
    ...base,
    agent: agentOf(str(said["provider"])) ?? base.agent,
    threadTitle: str(said["targetTitle"]),
    state: "answered",
    answer,
    partial: str(said["incomplete"]) !== null,
    model: str(said["model"]),
    durationMs: typeof said["durationMs"] === "number" ? said["durationMs"] : null,
  };
};
