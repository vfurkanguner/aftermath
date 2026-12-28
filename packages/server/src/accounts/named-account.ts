import { ACCOUNT_KIND_INFO, ACCOUNT_KINDS, type AccountKind } from "@aftermath/contracts";
import { Effect } from "effect";
import type { AccountServiceShape } from "./account-service.js";

/** The kind of account a chat of `agent` runs on (an agent without accounts of its own: Claude's). */
export const accountKindOf = (agent: string): AccountKind => ACCOUNT_KINDS.find((k) => k === agent) ?? "claude";

/**
 * The account another machine means by `name` for a chat of `agent`: the live one of the same name
 * and kind here, else the default (also for `null`, its default account). A move's import, its
 * readiness check and the sign-in started from there all use this one.
 */
export const accountNamed = (accounts: Pick<AccountServiceShape, "defaultFor" | "list">, agent: string, name: string | null) =>
  Effect.gen(function* () {
    const kind = accountKindOf(agent);
    const fallback = yield* accounts.defaultFor(kind);
    if (name === null) return fallback;
    const all = yield* accounts.list();
    return all.find((a) => a.kind === kind && a.name === name) ?? fallback;
  });

/** Whether an agent keeps its login in the account's config folder (Antigravity and Muse: the OS keyring, one for every account). */
export const loginInConfigDir = (agent: string): boolean => ACCOUNT_KIND_INFO[accountKindOf(agent)].configDirEnv !== "";

/** Whether that account's login lives in a config folder of its own, so the CLI's plain login does not reach it. */
export const hasOwnConfig = (accounts: Pick<AccountServiceShape, "defaultFor" | "list">, agent: string, name: string | null) =>
  accountNamed(accounts, agent, name).pipe(Effect.map((a) => loginInConfigDir(agent) && a.configDir !== null));
