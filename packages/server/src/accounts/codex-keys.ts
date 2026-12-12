import { type AccountContext, AccountInvalid, type AccountNotFound, DbError } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import { AgentRegistry } from "../agents/registry.js";
import { AccountService } from "./account-service.js";

/*
 * Codex as a second agent: a Codex account's OpenAI API key (its sign-in instead of the CLI's
 * own login). Sealed at rest with the data key (`auth/sealed.ts`); opened only to hand it to the
 * Codex app-server at its start (the registry's key source). Never returned, logged or echoed:
 * the RPCs say only whether one is set.
 */

export class CodexKeys extends Context.Service<
  CodexKeys,
  {
    /** Stores (sealed) or, with an empty key, clears the account's key. */
    readonly set: (accountId: string, apiKey: string) => Effect.Effect<{ readonly set: boolean }, AccountNotFound | AccountInvalid | DbError>;
    readonly state: (accountId: string) => Effect.Effect<{ readonly set: boolean }, AccountNotFound | DbError>;
  }
>()("aftermath/CodexKeys") {}

const dbError = () => new DbError({ message: "account api key" });

export const codexKeysLayer = (sealer: Sealer | undefined) =>
  Layer.effect(
    CodexKeys,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const accounts = yield* AccountService;
      const registry = yield* AgentRegistry;
      const read = (accountId: string) =>
        sql<{ sealed: string }>`SELECT sealed FROM account_api_keys WHERE account_id = ${accountId}`.pipe(
          Effect.map((rows) => rows[0]?.sealed ?? null),
        );
      // The Codex adapter asks at each app-server start; a key that does not open is no key.
      registry.setApiKeySource((account: AccountContext) =>
        Effect.runPromise(
          read(account.id).pipe(
            Effect.map((sealed) => {
              if (sealed === null || sealer === undefined) return null;
              try {
                return new TextDecoder().decode(sealer.open(sealed));
              } catch {
                console.error("[server] accounts: an api key did not open");
                return null;
              }
            }),
            Effect.orElseSucceed(() => null),
          ),
        ),
      );
      const codexAccount = (accountId: string) =>
        Effect.gen(function* () {
          const account = yield* accounts.get(accountId);
          if (account.kind !== "codex") return yield* Effect.fail(new AccountInvalid({ reason: "kind" }));
          return account;
        });
      return CodexKeys.of({
        set: (accountId, apiKey) =>
          Effect.gen(function* () {
            yield* codexAccount(accountId);
            const key = apiKey.trim();
            if (key === "") {
              yield* sql`DELETE FROM account_api_keys WHERE account_id = ${accountId}`.pipe(Effect.mapError(dbError));
              return { set: false };
            }
            if (sealer === undefined || /\s/.test(key)) return yield* Effect.fail(new AccountInvalid({ reason: "api-key" }));
            const sealed = sealer.seal(new TextEncoder().encode(key));
            const now = new Date().toISOString();
            yield* sql`INSERT INTO account_api_keys (account_id, sealed, updated_at) VALUES (${accountId}, ${sealed}, ${now})
              ON CONFLICT(account_id) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at`.pipe(
              Effect.mapError(dbError),
            );
            return { set: true };
          }),
        state: (accountId) =>
          Effect.gen(function* () {
            yield* accounts.get(accountId);
            return { set: (yield* read(accountId).pipe(Effect.mapError(dbError))) !== null };
          }),
      });
    }),
  );
