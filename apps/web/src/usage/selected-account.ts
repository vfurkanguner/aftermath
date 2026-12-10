import type { Account } from "@aftermath/contracts";

/**
 * The selected Claude account: the one the owner picked last (in the composer's account picker or
 * Settings → Accounts' "Default"), stored server-side as the kind's default; new chats start on
 * it. The sidebar's Usage chip shows its plan, the Usage panel marks it "Current". `undefined`
 * until the accounts are known (or with no Claude account).
 */
export const selectedClaudeAccount = (accounts: ReadonlyArray<Account> | null): Account | undefined => {
  const claude = (accounts ?? []).filter((a) => a.kind === "claude");
  return claude.find((a) => a.isDefault) ?? claude[0];
};
