import type { BoardRule } from "@aftermath/contracts";
import { actionErrorCopy } from "./board";
import { call } from "./connection";

/**
 * P7f: a board's automation rules (`GetBoardRules` / `SetBoardRules`). The settings sheet is the
 * only reader, so nothing is cached: the Automations pane holds the list it read or saved last.
 */

/** `GetBoardRules`: the board's rules (none stored: an empty list), or null when it cannot be read. */
export const getBoardRules = async (projectId: string): Promise<ReadonlyArray<BoardRule> | null> => {
  const r = await call((c) => c.GetBoardRules({ projectId }));
  return r.ok ? r.value.rules : null;
};

/** Why `SetBoardRules` refused: `BoardRuleInvalid`'s rule index (-1: the list) and its message. */
export type SetBoardRulesResult =
  | { readonly ok: true; readonly rules: ReadonlyArray<BoardRule> }
  | { readonly ok: false; readonly error: string; readonly index: number | null };

const ruleInvalid = (error: unknown): { readonly index: number; readonly message: string } | null =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "BoardRuleInvalid" &&
  "index" in error &&
  typeof error.index === "number" &&
  "message" in error &&
  typeof error.message === "string"
    ? { index: error.index, message: error.message }
    : null;

/** `SetBoardRules`: replaces the board's rules; the stored list, or the refusal's words. */
export const setBoardRules = async (projectId: string, rules: ReadonlyArray<BoardRule>): Promise<SetBoardRulesResult> => {
  const r = await call((c) => c.SetBoardRules({ projectId, rules: [...rules] }));
  if (r.ok) return { ok: true, rules: r.value.rules };
  const invalid = ruleInvalid(r.error);
  return invalid === null ? { ok: false, error: actionErrorCopy(r.error), index: null } : { ok: false, error: invalid.message, index: invalid.index };
};
