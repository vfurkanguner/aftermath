import { ACCOUNT_KINDS, type Account, type AccountKind, accountSignedIn, type RateLimitStatus } from "@aftermath/contracts";
import { selectedAccountOf } from "./selected-account";

/*
 * Which accounts the status bar asks for their plan usage without a click. Every check starts the
 * agent's own CLI, so only the accounts new chats start on are asked, and seldom.
 */

const MINUTE = 60_000;
/** The agents that report plan limits. */
const KINDS: ReadonlyArray<AccountKind> = ["claude", "codex", "antigravity"];
const NEVER = Object.fromEntries(ACCOUNT_KINDS.map((kind) => [kind, Number.POSITIVE_INFINITY])) as Record<AccountKind, number>;
/** A reading older than this is asked again. Claude's check is light; the others start a CLI. */
const STALE_AFTER_MS: Readonly<Record<AccountKind, number>> = { ...NEVER, claude: 5 * MINUTE, codex: 30 * MINUTE, antigravity: 30 * MINUTE };
/** The least time between two checks the app starts by itself for one account. */
export const AUTO_CHECK_EVERY_MS: Readonly<Record<AccountKind, number>> = { ...NEVER, claude: 2 * MINUTE, codex: 10 * MINUTE, antigravity: 10 * MINUTE };

/** After a check that found no plan limits (an API key): the login may be another one by then. */
export const NO_PLAN_RECHECK_MS = 60 * MINUTE;


/** The accounts Refresh asks: each agent's selected account, when it is signed in. */
export const checkableAccounts = (accounts: ReadonlyArray<Account> | null): ReadonlyArray<Account> =>
  KINDS.flatMap((kind) => {
    const account = selectedAccountOf((accounts ?? []).filter(accountSignedIn), kind);
    return account === undefined || account.apiKey === true ? [] : [account];
  });

/**
 * The accounts whose readings are due. Claude reports its limits with every turn, so an account
 * without any is left alone until its first turn. Antigravity's turns report none and Codex's name
 * nobody, so a signed-in account of theirs with no reading (or, Codex, no name) is asked.
 */
export const dueChecks = (
  accounts: ReadonlyArray<Account> | null,
  limits: ReadonlyArray<RateLimitStatus>,
  now: number,
): ReadonlyArray<Account> =>
  checkableAccounts(accounts).filter((a) => {
    const own = limits.filter((l) => l.accountId === a.id);
    if (a.kind !== "claude") {
      if (a.status !== "ok") return false;
      if (own.length === 0 || (a.kind === "codex" && (a.identity?.email ?? null) === null)) return true;
    }
    if (own.length === 0) return false;
    const newest = Math.max(...own.map((l) => Date.parse(l.observedAt) || 0));
    return now - newest > STALE_AFTER_MS[a.kind] || own.some((l) => l.resetsAt !== null && Date.parse(l.resetsAt) <= now);
  });
