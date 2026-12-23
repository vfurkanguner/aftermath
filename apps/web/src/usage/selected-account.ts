import { ACCOUNT_KINDS, type Account, type AccountKind } from "@aftermath/contracts";

/**
 * The accounts an account menu offers when picking one may switch the agent too (a draft's picker,
 * the sidebar's menu): every account of `current`'s kind, then, grouped by provider in
 * `ACCOUNT_KINDS` order, the accounts of every other available agent that are not signed out. An
 * `unknown` status counts as usable: Muse has no status command, and a seeded default is
 * `unknown` until checked.
 */
export const switchableAccounts = (
  accounts: ReadonlyArray<Account> | null,
  availableKinds: ReadonlySet<string>,
  current: AccountKind | undefined,
): ReadonlyArray<Account> =>
  ACCOUNT_KINDS.flatMap((kind) =>
    (accounts ?? []).filter(
      (a) => a.kind === kind && (kind === current || (a.status !== "needs-login" && availableKinds.has(kind))),
    ),
  );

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
