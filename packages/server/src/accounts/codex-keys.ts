import {
  type AccountContext,
  AccountInvalid,
  type AccountNotFound,
  type AntigravitySignInMethod,
  type AntigravitySignInState,
  DbError,
} from "@aftermath/contracts";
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
 *
 * Antigravity accounts keep their sign-in in the same table, sealed as a whole (JSON: a Gemini API
 * key, or a Vertex AI project, location and optional key; `antigravitySignInOf` reads it); no row
 * is agy's own Google login.
 */

/** A Google Cloud project id or location as Aftermath accepts it (no spaces, no quotes). */
const GCP_FIELD = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export class CodexKeys extends Context.Service<
  CodexKeys,
  {
    /** Stores (sealed) or, with an empty key, clears the account's key. */
    readonly set: (accountId: string, apiKey: string) => Effect.Effect<{ readonly set: boolean }, AccountNotFound | AccountInvalid | DbError>;
    readonly state: (accountId: string) => Effect.Effect<{ readonly set: boolean }, AccountNotFound | DbError>;
    /** An Antigravity account's sign-in (`SetAntigravitySignIn`); `google` clears what is stored. */
    readonly setAntigravity: (
      accountId: string,
      signIn: { readonly method: AntigravitySignInMethod; readonly apiKey: string; readonly project: string; readonly location: string },
    ) => Effect.Effect<AntigravitySignInState, AccountNotFound | AccountInvalid | DbError>;
    readonly antigravityState: (accountId: string) => Effect.Effect<AntigravitySignInState, AccountNotFound | AccountInvalid | DbError>;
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
      const antigravityAccount = (accountId: string) =>
        Effect.gen(function* () {
          const account = yield* accounts.get(accountId);
          if (account.kind !== "antigravity") return yield* Effect.fail(new AccountInvalid({ reason: "kind" }));
          return account;
        });
      const opened = (sealed: string | null): Record<string, unknown> | null => {
        if (sealed === null || sealer === undefined) return null;
        try {
          const value: unknown = JSON.parse(new TextDecoder().decode(sealer.open(sealed)));
          return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
        } catch {
          return null;
        }
      };
      /** What Settings may see of a stored sign-in: never the key. */
      const stateOf = (value: Record<string, unknown> | null): AntigravitySignInState => {
        const method = value?.["method"];
        if (method === "gemini-api-key") return { method, project: null, location: null, keySet: typeof value?.["apiKey"] === "string" };
        if (method === "vertex") {
          return {
            method,
            project: typeof value?.["project"] === "string" ? value["project"] : null,
            location: typeof value?.["location"] === "string" ? value["location"] : null,
            keySet: typeof value?.["apiKey"] === "string",
          };
        }
        return { method: "google", project: null, location: null, keySet: false };
      };
      const markOk = (accountId: string) =>
        typeof accounts.markStatus === "function" ? accounts.markStatus(accountId, "ok").pipe(Effect.ignore) : Effect.void;
      // Boot: accounts with stored API keys / Vertex sign-in are already signed in (`ok`).
      const storedKeyIds = yield* sql<{ account_id: string }>`SELECT account_id FROM account_api_keys`.pipe(
        Effect.map((rows) => rows.map((r) => r.account_id)),
        Effect.orElseSucceed(() => [] as string[]),
      );
      for (const accountId of storedKeyIds) {
        const acct = yield* accounts.get(accountId).pipe(Effect.option);
        if (acct._tag === "Some" && acct.value.status === "unknown" && acct.value.kind !== "claude") {
          yield* markOk(accountId);
        }
      }
      return CodexKeys.of({
        setAntigravity: (accountId, signIn) =>
          Effect.gen(function* () {
            yield* antigravityAccount(accountId);
            if (signIn.method === "google") {
              yield* sql`DELETE FROM account_api_keys WHERE account_id = ${accountId}`.pipe(Effect.mapError(dbError));
              return stateOf(null);
            }
            const given = signIn.apiKey.trim();
            // A save of the same method with no new key keeps the stored one (Settings never sees a
            // key, so changing a Vertex project or location sends none).
            const stored = given === "" ? opened(yield* read(accountId).pipe(Effect.mapError(dbError))) : null;
            const kept = stored?.["method"] === signIn.method && typeof stored["apiKey"] === "string" ? stored["apiKey"] : "";
            const key = given === "" ? kept : given;
            const project = signIn.project.trim();
            const location = signIn.location.trim();
            if (sealer === undefined || /\s/.test(key)) return yield* Effect.fail(new AccountInvalid({ reason: "api-key" }));
            if (signIn.method === "gemini-api-key" && key === "") return yield* Effect.fail(new AccountInvalid({ reason: "api-key" }));
            if (signIn.method === "vertex" && (!GCP_FIELD.test(project) || !GCP_FIELD.test(location))) {
              return yield* Effect.fail(new AccountInvalid({ reason: "api-key" }));
            }
            const value =
              signIn.method === "gemini-api-key"
                ? { method: "gemini-api-key", apiKey: key }
                : { method: "vertex", project, location, ...(key === "" ? {} : { apiKey: key }) };
            const sealed = sealer.seal(new TextEncoder().encode(JSON.stringify(value)));
            const now = new Date().toISOString();
            yield* sql`INSERT INTO account_api_keys (account_id, sealed, updated_at) VALUES (${accountId}, ${sealed}, ${now})
              ON CONFLICT(account_id) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at`.pipe(
              Effect.mapError(dbError),
            );
            yield* markOk(accountId);
            return stateOf(value);
          }),
        antigravityState: (accountId) =>
          Effect.gen(function* () {
            yield* antigravityAccount(accountId);
            return stateOf(opened(yield* read(accountId).pipe(Effect.mapError(dbError))));
          }),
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
            yield* markOk(accountId);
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
