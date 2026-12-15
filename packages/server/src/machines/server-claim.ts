import { randomInt, timingSafeEqual } from "node:crypto";
import { SERVER_CLAIM_CODE_CHARS, SERVER_CLAIM_TTL_MS } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as settingsDb from "../db/settings.js";
import type { ServerClaim } from "../remote/account-admission.js";

/*
 * An own server's claim (Cloud 2, "Add a machine → Own server"): the server never signs in. While
 * nobody owns it, it holds one one-time code (printed at start with its pair link, which the owner
 * pastes under Add a machine → Own server; `aftermath pair` shows it again, with a QR code, and
 * `aftermath pair --new` replaces it); the first
 * signed-in Mac that presents the code together with a valid account token binds the server to that
 * account, for good. A code is good for `SERVER_CLAIM_TTL_MS`; a new one is made when asked after that.
 * The owner is kept in settings (`server.owner`): `{ sub, name, email }`.
 */

export const SERVER_OWNER_KEY = "server.owner";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const newClaimCode = (): string => Array.from({ length: SERVER_CLAIM_CODE_CHARS }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

/** `ABCDEFGH` → `ABCD-EFGH`, how the server prints it. */
export const claimCodeText = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

type Owner = { readonly sub: string; readonly name: string; readonly email: string };

const parseOwner = (text: string): Owner | undefined => {
  try {
    const o = JSON.parse(text) as Partial<Owner>;
    return typeof o.sub === "string" && o.sub !== "" ? { sub: o.sub, name: String(o.name ?? ""), email: String(o.email ?? "") } : undefined;
  } catch {
    return undefined;
  }
};

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface ServerClaimControl extends ServerClaim {
  /** The code to print now (a fresh one once the last expired); undefined once claimed. */
  readonly currentCode: Effect.Effect<string | undefined>;
  /**
   * The offer the `aftermath pair` CLI shows: the current code and until when it is good (a fresh
   * one once the last expired, or now when `fresh`); undefined once claimed.
   */
  readonly offer: (fresh: boolean) => Effect.Effect<{ readonly code: string; readonly until: number } | undefined>;
}

export const makeServerClaim = (sql: SqlClient.SqlClient, now: () => number = Date.now): ServerClaimControl => {
  const withSql = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(e, SqlClient.SqlClient, sql);
  let code: { readonly value: string; readonly until: number } | undefined;
  /** The code the last claim used: given back by `release` when that claim's admission failed. */
  let spent: { readonly value: string; readonly until: number } | undefined;

  const owner: ServerClaim["owner"] = withSql(settingsDb.get(SERVER_OWNER_KEY)).pipe(
    Effect.map((o) => (Option.isSome(o) ? parseOwner(o.value) : undefined)),
    Effect.orElseSucceed(() => undefined),
  );

  const offer: ServerClaimControl["offer"] = (fresh) =>
    Effect.gen(function* () {
      if ((yield* owner) !== undefined) return undefined;
      if (fresh || code === undefined || code.until <= now()) code = { value: newClaimCode(), until: now() + SERVER_CLAIM_TTL_MS };
      return { code: code.value, until: code.until };
    });

  const currentCode: ServerClaimControl["currentCode"] = offer(false).pipe(Effect.map((o) => o?.code));

  const redeem: ServerClaim["redeem"] = (given, account) =>
    Effect.gen(function* () {
      const held = code;
      const normalized = given.replace(/[\s-]/g, "").toUpperCase();
      if (held === undefined || held.until <= now() || !same(normalized, held.value)) return false;
      // One use: gone before anything yields, so a second presenter checking at the same time
      // finds no code and never races its account in.
      code = undefined;
      if ((yield* owner) !== undefined) return false;
      spent = held;
      yield* withSql(settingsDb.set(SERVER_OWNER_KEY, JSON.stringify(account)));
      return true;
    }).pipe(Effect.orElseSucceed(() => false));

  const release: ServerClaim["release"] = (sub) =>
    Effect.gen(function* () {
      if ((yield* owner)?.sub !== sub) return;
      yield* withSql(settingsDb.remove(SERVER_OWNER_KEY));
      if (code === undefined && spent !== undefined) code = spent;
      spent = undefined;
    }).pipe(Effect.ignore);

  return { owner, redeem, release, currentCode, offer };
};
