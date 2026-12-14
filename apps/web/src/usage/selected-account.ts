import type { Account, AccountKind } from "@aftermath/contracts";

/** The selected account of one agent: its default (new chats start on it), else its first. */
export const selectedAccountOf = (accounts: ReadonlyArray<Account> | null, kind: AccountKind): Account | undefined => {
  const ofKind = (accounts ?? []).filter((a) => a.kind === kind);
  return ofKind.find((a) => a.isDefault) ?? ofKind[0];
};

/**
 * The selected Claude account: the one the owner picked last (in the composer's account picker or
 * Settings → Accounts' "Default"), stored server-side as the kind's default; new chats start on
 * it. The sidebar's Usage chip shows its plan, the Usage panel marks it "Current". `undefined`
 * until the accounts are known (or with no Claude account).
 */
export const selectedClaudeAccount = (accounts: ReadonlyArray<Account> | null): Account | undefined =>
  selectedAccountOf(accounts, "claude");

/**
 * Codex as a second agent: the Usage chip's accounts. `primary` is what the chip itself reads (the
 * selected Claude account; the selected Codex account when there is no Claude one); `others` are
 * the other agents' selected accounts, which its tooltip lists under it.
 */
export const chipAccounts = (
  accounts: ReadonlyArray<Account> | null,
): { readonly primary: Account | undefined; readonly others: ReadonlyArray<Account> } => {
  // Claude's first, then Codex's, then Antigravity's: the first is the chip's, the rest its tooltip's.
  const selected = (["claude", "codex", "antigravity"] as const).flatMap((kind) => {
    const account = selectedAccountOf(accounts, kind);
    return account === undefined ? [] : [account];
  });
  return { primary: selected[0], others: selected.slice(1) };
};
