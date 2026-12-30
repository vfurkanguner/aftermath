import { AccountRpcs, isMoreAgent, TerminalUnavailable } from "@aftermath/contracts";
import { Effect } from "effect";
import { dbBoundary, dbBoundaryStream } from "../handlers/chat.js";
import { loginPathReady } from "../login-path.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { UsageService } from "../usage/usage-service.js";
import { AccountService } from "./account-service.js";
import { CodexKeys } from "./codex-keys.js";
import { detectInstalledAgents } from "./detect-agents.js";

/**
 * Account RPCs (phase 9). Task 5 composes this layer in `http.ts` in place of the stub. Names,
 * paths and CLI output never reach a log line or an error message: errors are the typed reasons.
 */
export const accountHandlersLayer = AccountRpcs.toLayer(
  Effect.gen(function* () {
    const accounts = yield* AccountService;
    const terminals = yield* TerminalService;
    const codexKeys = yield* CodexKeys;
    const usage = yield* UsageService;
    return {
      DetectAgents: ({ refresh }) => Effect.promise(() => detectInstalledAgents({ refresh: refresh === true })),
      WatchAccounts: () => accounts.changes.pipe(dbBoundaryStream("WatchAccounts")),
      CreateAccount: ({ kind, name, configDir, shareSetup }) =>
        accounts.create({ kind, name, configDir, shareSetup }).pipe(dbBoundary("CreateAccount")),
      RenameAccount: ({ accountId, name }) => accounts.rename(accountId, name).pipe(dbBoundary("RenameAccount")),
      SetDefaultAccount: ({ kind, accountId }) =>
        accounts.setDefault(kind, accountId).pipe(dbBoundary("SetDefaultAccount")),
      RemoveAccount: ({ accountId }) =>
        accounts
          .remove(accountId)
          .pipe(Effect.tap(() => usage.clearAccountLimits(accountId)), dbBoundary("RemoveAccount")),
      RelinkAccountSetup: ({ accountId, entry }) =>
        accounts.relink(accountId, entry).pipe(dbBoundary("RelinkAccountSetup")),
      CheckAccountLogin: ({ accountId, identityOnly }) => accounts.checkLogin(accountId, identityOnly === true).pipe(
          // An install terminal of a further agent ended: it is offered from now on.
          Effect.tap((a) => (isMoreAgent(a.kind) ? Effect.promise(() => detectInstalledAgents({ refresh: true })) : Effect.void)),
          dbBoundary("CheckAccountLogin")),
      SetAccountApiKey: ({ accountId, apiKey }) => codexKeys.set(accountId, apiKey).pipe(dbBoundary("SetAccountApiKey")),
      GetAccountApiKey: ({ accountId }) => codexKeys.state(accountId).pipe(dbBoundary("GetAccountApiKey")),
      SetAntigravitySignIn: ({ accountId, method, apiKey, project, location }) =>
        codexKeys
          .setAntigravity(accountId, { method, apiKey: apiKey ?? "", project: project ?? "", location: location ?? "" })
          .pipe(dbBoundary("SetAntigravitySignIn")),
      GetAntigravitySignIn: ({ accountId }) => codexKeys.antigravityState(accountId).pipe(dbBoundary("GetAntigravitySignIn")),
      OpenAccountTerminal: ({ accountId, action, cols, rows }) =>
        Effect.gen(function* () {
          yield* Effect.promise(loginPathReady);
          const { account, command } = yield* accounts.terminalCommand(accountId, action);
          if (action === "login" || action === "login-code" || action === "logout") {
            yield* usage.clearAccountLimits(accountId);
          }
          // No action for this agent, or a test run without the stand-in CLI: nothing is spawned.
          if (command === null) {
            console.error("[server] accounts: terminal refused (no CLI may run)");
            return yield* new TerminalUnavailable({ reason: "spawn-failed" });
          }
          return yield* terminals.openAccountTerminal(account, command, { cols, rows });
        }).pipe(dbBoundary("OpenAccountTerminal")),
    };
  }),
);
