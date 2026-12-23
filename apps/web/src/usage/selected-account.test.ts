import type { Account } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { chipAccounts, selectedAccountOf, selectedClaudeAccount, switchableAccounts } from "./selected-account";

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

describe("the accounts a switching menu offers (sidebar, a draft's picker)", () => {
  const withStatus = (a: Account, status: Account["status"]): Account => ({ ...a, status }) as Account;

  it("lists every available agent's usable accounts, grouped by provider, the current kind's all", () => {
    const accounts = [
      acc("m1", "muse", true),
      withStatus(acc("x1", "codex", true), "needs-login"),
      withStatus(acc("c2", "claude", false), "needs-login"),
      withStatus(acc("c1", "claude", true), "ok"),
      withStatus(acc("g1", "antigravity", true), "ok"),
    ];
    const kinds = new Set(["claude", "codex", "antigravity", "muse"]);
    // Muse's `unknown` counts (it has no status command); a signed-out Codex does not; Claude's own all show.
    expect(switchableAccounts(accounts, kinds, "claude").map((a) => a.id)).toEqual(["c2", "c1", "g1", "m1"]);
  });

  it("leaves out agents that are not available (CLI missing)", () => {
    const accounts = [withStatus(acc("c1", "claude", true), "ok"), acc("x1", "codex", true)];
    expect(switchableAccounts(accounts, new Set(["claude"]), "claude").map((a) => a.id)).toEqual(["c1"]);
    expect(switchableAccounts(null, new Set(["claude"]), "claude")).toEqual([]);
  });
});
