import { AccountRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { notWired, notWiredStream } from "./not-wired.js";

/**
 * Phase 9 Task 0 stub: every account RPC fails `DbError("not wired")`, so nothing can look like
 * it succeeded before the account service replaces this layer.
 */
export const accountHandlersLayer = AccountRpcs.toLayer(
  Effect.succeed({
    WatchAccounts: notWiredStream,
    CreateAccount: notWired,
    RenameAccount: notWired,
    SetDefaultAccount: notWired,
    RemoveAccount: notWired,
    RelinkAccountSetup: notWired,
    CheckAccountLogin: notWired,
    OpenAccountTerminal: notWired,
  }),
);
