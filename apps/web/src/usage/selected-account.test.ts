import type { Account } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { chipAccounts, selectedAccountOf, selectedClaudeAccount } from "./selected-account";

const acc = (id: string, kind: Account["kind"], isDefault: boolean): Account =>
  ({ id, kind, name: id, isDefault, configDir: null, identity: null, status: "unknown" }) as unknown as Account;

describe("the Usage chip's accounts", () => {
  it("reads the selected Claude account and lists the selected Codex account under it", () => {
    const accounts = [acc("c2", "claude", false), acc("c1", "claude", true), acc("x2", "codex", false), acc("x1", "codex", true)];
    expect(selectedClaudeAccount(accounts)?.id).toBe("c1");
    expect(selectedAccountOf(accounts, "codex")?.id).toBe("x1");
    const { primary, others } = chipAccounts(accounts);
    expect(primary?.id).toBe("c1");
    expect(others.map((a) => a.id)).toEqual(["x1"]);
  });

  it("falls back to the Codex account when there is no Claude account, and to nothing when there is none", () => {
    expect(chipAccounts([acc("x1", "codex", true)])).toEqual({ primary: expect.objectContaining({ id: "x1" }), others: [] });
    expect(chipAccounts([acc("c1", "claude", true)]).others).toEqual([]);
    expect(chipAccounts(null)).toEqual({ primary: undefined, others: [] });
  });
});
