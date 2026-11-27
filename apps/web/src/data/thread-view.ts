import type { StoredAttachmentRef, ThreadEvent } from "@aftermath/contracts";

export type TurnState = "running" | "completed" | "failed" | "interrupted";
export type Decision = "approve" | "approve-always" | "deny" | "cancelled";

export type PartView =
  | { kind: "text"; partId: string; text: string }
  | { kind: "notice"; seq: number; text: string }
  | { kind: "reasoning"; partId: string; text: string }
  | {
      kind: "tool";
      toolCallId: string;
      name: string;
      input: unknown;
      output: string | null;
      isError: boolean;
    }
  | {
      kind: "approval";
      requestId: string;
      toolName: string;
      input: unknown;
      reason: "ask-mode" | "outside-cwd";
      path: string | null;
      allowAlways: boolean;
      decision: Decision | null;
    };

export interface TurnView {
  turnId: string;
  userText: string;
  /** Attachments of the user message; `mime` is the stored (sniffed) type as a plain string. */
  userAttachments: StoredAttachmentRef[];
  state: TurnState;
  error: string | null;
  interruptedBy: "user" | "app-restart" | null;
  parts: PartView[];
  usage: { inputTokens: number; outputTokens: number; costUsd: number | null } | null;
}

export interface ThreadView {
  lastSeq: number;
  turns: TurnView[];
  sessionId: string | null;
}

export const emptyThreadView: ThreadView = { lastSeq: 0, turns: [], sessionId: null };

const newTurn = (turnId: string): TurnView => ({
  turnId,
  userText: "",
  userAttachments: [],
  state: "running",
  error: null,
  interruptedBy: null,
  parts: [],
  usage: null,
});

const appendText = (parts: PartView[], kind: "text" | "reasoning", partId: string, text: string) => {
  const i = parts.findIndex((p) => p.kind === kind && p.partId === partId);
  if (i === -1) return [...parts, { kind, partId, text }];
  return parts.map((p, j) => (j === i && (p.kind === "text" || p.kind === "reasoning") ? { ...p, text: p.text + text } : p));
};

const mapPart = (
  parts: PartView[],
  match: (p: PartView) => boolean,
  change: (p: PartView) => PartView,
): PartView[] => parts.map((p) => (match(p) ? change(p) : p));

/** Pure and idempotent: an event with `seq <= lastSeq` is a replay and is ignored. */
export const foldThread = (view: ThreadView, e: ThreadEvent): ThreadView => {
  if (e.seq <= view.lastSeq) return view;
  const body = e.body;
  if (body.type === "session") {
    return { ...view, lastSeq: e.seq, sessionId: body.sessionId };
  }
  const known = view.turns.some((t) => t.turnId === e.turnId);
  const turns = known ? view.turns : [...view.turns, newTurn(e.turnId)];
  const update = (change: (t: TurnView) => TurnView): ThreadView => ({
    ...view,
    lastSeq: e.seq,
    turns: turns.map((t) => (t.turnId === e.turnId ? change(t) : t)),
  });
  switch (body.type) {
    case "user-message":
      return update((t) => ({
        ...t,
        userText: body.text,
        userAttachments: [...(body.attachments ?? [])],
      }));
    case "turn-started":
      return update((t) => t);
    case "text-delta":
      return update((t) => ({ ...t, parts: appendText(t.parts, "text", body.partId, body.text) }));
    case "reasoning-delta":
      return update((t) => ({
        ...t,
        parts: appendText(t.parts, "reasoning", body.partId, body.text),
      }));
    case "tool-call":
      return update((t) => ({
        ...t,
        parts: [
          ...t.parts,
          {
            kind: "tool",
            toolCallId: body.toolCallId,
            name: body.name,
            input: body.input,
            output: null,
            isError: false,
          },
        ],
      }));
    case "tool-result":
      return update((t) => ({
        ...t,
        parts: mapPart(
          t.parts,
          (p) => p.kind === "tool" && p.toolCallId === body.toolCallId,
          (p) => (p.kind === "tool" ? { ...p, output: body.output, isError: body.isError } : p),
        ),
      }));
    case "approval-request":
      return update((t) => ({
        ...t,
        parts: [
          ...t.parts,
          {
            kind: "approval",
            requestId: body.requestId,
            toolName: body.toolName,
            input: body.input,
            reason: body.reason,
            path: body.path,
            allowAlways: body.allowAlways,
            decision: null,
          },
        ],
      }));
    case "approval-resolved":
      return update((t) => ({
        ...t,
        parts: mapPart(
          t.parts,
          (p) => p.kind === "approval" && p.requestId === body.requestId,
          (p) => (p.kind === "approval" ? { ...p, decision: body.decision } : p),
        ),
      }));
    case "usage":
      return update((t) => ({
        ...t,
        usage: {
          inputTokens: body.inputTokens,
          outputTokens: body.outputTokens,
          costUsd: body.costUsd,
        },
      }));
    case "turn-completed":
      return update((t) => ({ ...t, state: "completed" }));
    case "turn-failed":
      return update((t) => ({ ...t, state: "failed", error: body.message }));
    case "turn-interrupted":
      return update((t) => ({ ...t, state: "interrupted", interruptedBy: body.reason }));
    case "notice":
      return update((t) => ({ ...t, parts: [...t.parts, { kind: "notice", seq: e.seq, text: body.text }] }));
  }
};
