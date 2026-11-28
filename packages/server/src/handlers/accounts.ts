import { AccountRpcs, DbError } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/** Fixed text: the account RPCs exist in the contract before the account service is built. */
const NOT_WIRED = "not wired";
const notWired = Effect.fail(new DbError({ message: NOT_WIRED }));

/**
 * Phase 9 Task 0 stub: every account RPC fails `DbError("not wired")`, so nothing can look like
 * it succeeded before the account service replaces this layer.
 */
export const accountHandlersLayer = AccountRpcs.toLayer(
  Effect.succeed({
    WatchAccounts: () => Stream.fail(new DbError({ message: NOT_WIRED })),
    CreateAccount: () => notWired,
    RenameAccount: () => notWired,
    SetDefaultAccount: () => notWired,
    RemoveAccount: () => notWired,
    RelinkAccountSetup: () => notWired,
    CheckAccountLogin: () => notWired,
    OpenAccountTerminal: () => notWired,
  }),
);
