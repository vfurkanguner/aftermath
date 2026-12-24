import { expect, test } from "vite-plus/test";
import { ownerMoveLine } from "./agent-tools.js";
import { movesResetRounds, ownerChatMove } from "./pipeline.js";

/*
 * 2026-12-06 ("Agent import"): a board-tool move made from the owner's own chat resets the card's
 * automatic rounds like a drag does; a card turn's, a board run's, an unprompted turn's and a
 * grantee's never do (an agent must not give itself endless rounds).
 */

const OWNER_CHAT = { origin: "owner", caller: "local", cardTurn: false, cardRun: false } as const;

/** The engine's decision for an agent move whose turn is `turn`, out of Review after 3 rounds. */
const agentResets = (turn: Parameters<typeof ownerChatMove>[0], toColumn: Parameters<typeof movesResetRounds>[0]["toColumn"] = "in_progress") =>
  movesResetRounds({ byAgent: true, forOwner: ownerChatMove(turn), from: "review", toColumn, usedRounds: 3 });

test("an owner-chat move resets the counter (this Mac or the owner's remote account)", () => {
  expect(ownerChatMove(OWNER_CHAT)).toBe(true);
  expect(ownerChatMove({ ...OWNER_CHAT, caller: "remote-owner" })).toBe(true);
  expect(agentResets(OWNER_CHAT)).toBe(true);
  expect(agentResets({ ...OWNER_CHAT, caller: "remote-owner" })).toBe(true);
});

test("an owner-chat move resets only into a column that starts a run", () => {
  expect(agentResets(OWNER_CHAT, "in_progress")).toBe(true);
  expect(movesResetRounds({ byAgent: true, forOwner: true, from: "in_progress", toColumn: "review", usedRounds: 2 })).toBe(true);
  expect(movesResetRounds({ byAgent: true, forOwner: true, from: "in_progress", toColumn: "test", usedRounds: 2 })).toBe(true);
  for (const toColumn of ["backlog", "todo", "done"] as const) expect(agentResets(OWNER_CHAT, toColumn)).toBe(false);
});

test("a card-turn move does not reset the counter", () => {
  // The card's own chat (implement, review or test), even on the owner's own message there.
  expect(ownerChatMove({ ...OWNER_CHAT, cardTurn: true })).toBe(false);
  // A turn behind a card run.
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "board", cardTurn: true, cardRun: true })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, cardRun: true })).toBe(false);
  expect(agentResets({ ...OWNER_CHAT, cardTurn: true })).toBe(false);
  expect(agentResets({ ...OWNER_CHAT, origin: "board", cardTurn: true, cardRun: true })).toBe(false);
});

test("a scheduled or unattended caller does not reset the counter", () => {
  // A board-started turn (the dispatcher, a pipeline step) and an unprompted turn (background work).
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "board" })).toBe(false);
  expect(ownerChatMove({ ...OWNER_CHAT, origin: "agent" })).toBe(false);
  expect(agentResets({ ...OWNER_CHAT, origin: "board" })).toBe(false);
  expect(agentResets({ ...OWNER_CHAT, origin: "agent" })).toBe(false);
});

test("a grantee (remote non-owner) chat does not reset the counter", () => {
  expect(ownerChatMove({ ...OWNER_CHAT, caller: "remote-non-owner" })).toBe(false);
  expect(agentResets({ ...OWNER_CHAT, caller: "remote-non-owner" })).toBe(false);
});

test("a drag still resets the counter on any move to another column", () => {
  for (const toColumn of ["backlog", "todo", "in_progress", "test", "done"] as const) {
    expect(movesResetRounds({ byAgent: false, forOwner: false, from: "review", toColumn, usedRounds: 3 })).toBe(true);
  }
  // Nothing to reset: within a column, or no round used.
  expect(movesResetRounds({ byAgent: false, forOwner: false, from: "review", toColumn: "review", usedRounds: 3 })).toBe(false);
  expect(movesResetRounds({ byAgent: false, forOwner: false, from: "review", toColumn: "in_progress", usedRounds: 0 })).toBe(false);
  expect(movesResetRounds({ byAgent: true, forOwner: true, from: "review", toColumn: "in_progress", usedRounds: 0 })).toBe(false);
});

test("the activity line says the move was made for the owner and reset the rounds", () => {
  expect(ownerMoveLine("in_progress", "Claude", "Agent import")).toBe(
    "Moved to In progress by Claude for the owner (thread “Agent import”); automatic rounds reset",
  );
});
