import { ACCOUNT_KIND_INFO, ACCOUNT_NAME_MAX, type Account, type AccountInvalidReason, type AccountKind } from "@aftermath/contracts";
import { useRef, useState } from "react";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";

const INVALID_COPY: Readonly<Record<AccountInvalidReason, string>> = {
  name: "Use a name of 1 to 40 characters that no other account has.",
  limit: "The account limit is reached. Remove one first.",
  "config-dir": "That config folder cannot be used (it must be an absolute, unused folder outside ~/.claude).",
  kind: "That account is not for this agent.",
  removed: "This account was removed.",
  "in-use": "This account is in use and cannot be changed that way.",
  "api-key": "That API key cannot be stored (no spaces; it needs Aftermath's data key).",
};
const FAILED_COPY = "That did not work. Check that Aftermath is connected, then try again.";

/** Copy for a failed account call: the server's reason when it gave one. */
export const failureCopy = (error: unknown): string => {
  const e = error as { _tag?: unknown; reason?: AccountInvalidReason } | null;
  return (e?._tag === "AccountInvalid" && e.reason !== undefined ? INVALID_COPY[e.reason] : undefined) ?? FAILED_COPY;
};

/**
 * A stored name no live account of `kind` has yet ("Claude 2", "Claude 3", …). It is only the
 * fallback: the UI names an account after its login (`accountLabel`).
 */
export const nextAccountName = (accounts: ReadonlyArray<Account>, kind: AccountKind): string => {
  const taken = new Set(accounts.filter((a) => a.kind === kind).map((a) => a.name.toLowerCase()));
  const base = ACCOUNT_KIND_INFO[kind].label;
  for (let n = 2; ; n += 1) {
    const name = `${base} ${n}`.slice(0, ACCOUNT_NAME_MAX);
    if (!taken.has(name.toLowerCase())) return name;
  }
};

/**
 * Creates an account of `kind`: no name and no options. It gets its own config dir (the owner's
 * setup shared) and its login terminal opens at once, so the login always lands in the new
 * account, never in an existing one's.
 */
export function useAddAccount(kind: AccountKind, accounts: ReadonlyArray<Account>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Accounts this button just created: the watched list may not hold them yet, and a quick second
  // click must not pick the same name again.
  const created = useRef<Account[]>([]);

  /** The new account, not signed in yet; `null` when it could not be made (`error` says why). */
  const create = async (): Promise<Account | null> => {
    setBusy(true);
    setError(null);
    const known = [...accounts, ...created.current.filter((c) => !accounts.some((a) => a.id === c.id))];
    const r = await call((c) => c.CreateAccount({ kind, name: nextAccountName(known, kind), shareSetup: true }));
    setBusy(false);
    if (!r.ok) {
      setError(failureCopy(r.error));
      return null;
    }
    created.current = [...created.current, r.value];
    return r.value;
  };
  /** Resolves to whether the account was made (and its login terminal opened). */
  const add = async (): Promise<boolean> => {
    const account = await create();
    if (account !== null) openAccountTerminal(account.id, "login");
    return account !== null;
  };
  return { add, create, busy, error };
}
