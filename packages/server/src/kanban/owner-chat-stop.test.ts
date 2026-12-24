import { BOARD_TOOL_NAMES } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { OWNER_CHAT_ONLY, ownerCancelLine, ownerResumeNowLine, ownerStopLine } from "./agent-tools.js";
import { ownerChatMove } from "./pipeline.js";

/*
 * 2026-12-07: `board_stop_card` and `board_resume_card` (and `board_move_card` of a running card)
 * act only for the owner's own chat, by the same caller rule as the rounds reset (`ownerChatMove`,
 * 5198fa4b). The tool refuses with `OWNER_CHAT_ONLY` whenever the rule says no.
 */

const OWNER_CHAT = { origin: "owner", caller: "local", cardTurn: false, cardRun: false } as const;

test("the tools are on the board server", () => {
  expect(BOARD_TOOL_NAMES).toContain("board_stop_card");
  expect(BOARD_TOOL_NAMES).toContain("board_resume_card");
});

test("the owner's own chat may stop, cancel and resume (this Mac or the owner's remote account)", () => {
  expect(ownerChatMove(OWNER_CHAT)).toBe(true);
  expect(ownerChatMove({ ...OWNER_CHAT, caller: "remote-owner" })).toBe(true);
});

test("a card turn is refused: its own chat, a review or test chat, a turn behind a card run", () => {
  expect(ownerChatMove({ ...OWNER_CHAT, cardTurn: true })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, cardRun: true })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "board", cardTurn: true, cardRun: true })).toBe(false);
});

test("a scheduled or unattended run is refused", () => {
  // A board-started turn (the dispatcher, a pipeline step), an unprompted turn, and an unattended
  // scheduled chat (agent-tools passes it as a card turn: `cardTurn || unattended`).
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "board" })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "agent" })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, cardTurn: true })).toBe(false);
});

test("a grantee (remote non-owner) chat is refused", () => {
  expect(ownerChatMove({ ...OWNER_CHAT, caller: "remote-non-owner" })).toBe(false);
});

test("the refusal tells the agent to ask the owner", () => {
  expect(OWNER_CHAT_ONLY).toContain("Only the owner's own chat");
  expect(OWNER_CHAT_ONLY).toContain("Ask the owner");
});

test("the activity lines name the agent, the owner and the chat", () => {
  expect(ownerStopLine("Claude", "Stop it")).toBe("Stopped by Claude for the owner (thread “Stop it”)");
  expect(ownerCancelLine("Claude", "Stop it")).toBe(
    "Cancelled by Claude for the owner (thread “Stop it”): archived in Backlog, not started or merged until the owner restores it",
  );
  expect(ownerResumeNowLine("Claude", "Limits back")).toBe("Resumed now by Claude for the owner (thread “Limits back”)");
});
