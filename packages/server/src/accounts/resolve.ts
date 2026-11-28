import { AccountInvalid, type AccountNotFound, type AgentId } from "@aftermath/contracts";
import { Effect } from "effect";
import type { AccountServiceShape } from "./account-service.js";

/**
 * The one rule for the account a new thread or card gets (chat's `createThread`, the board's
 * create and account change): the given account when it exists (`AccountNotFound`), is of the
 * agent's kind (`AccountInvalid{ kind }`) and is not removed (`AccountInvalid{ removed }`); the
 * settings' default of the agent's kind when none is given. Returns the id only: rows store the
 * id, and every turn resolves it again, so a later removal is seen.
 */
export const resolveAccountFor = (
  accounts: AccountServiceShape,
  agent: AgentId,
  accountId: string | undefined,
): Effect.Effect<string, AccountNotFound | AccountInvalid> =>
  Effect.gen(function* () {
    if (accountId === undefined) return (yield* accounts.defaultFor(agent)).id;
    const account = yield* accounts.get(accountId);
    if (account.kind !== agent) return yield* Effect.fail(new AccountInvalid({ reason: "kind" }));
    return (yield* accounts.contextFor(accountId)).id;
  });
