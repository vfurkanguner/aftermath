import type { Account } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { withDefault } from "./accounts";

const account = (id: string, kind: string, isDefault: boolean): Account => ({ id, kind, isDefault }) as unknown as Account;

describe("withDefault (the last selected account, shown at once)", () => {
  test("makes the pick its kind's only default, leaving other kinds and unchanged rows alone", () => {
    const a = account("a", "claude", true);
    const b = account("b", "claude", false);
    const c = account("c", "claude", false);
    const x = account("x", "codex", true);
    const next = withDefault([a, b, c, x], "b");
    expect(next.map((r) => [r.id, r.isDefault])).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
      ["x", true],
    ]);
    // Rows that did not change keep their objects (a memoised row does not re-render).
    expect(next[2]).toBe(c);
    expect(next[3]).toBe(x);
  });

  test("is the same list when the pick is already the default, or unknown", () => {
    const list = [account("a", "claude", true), account("b", "claude", false)];
    expect(withDefault(list, "a")).toBe(list);
    expect(withDefault(list, "gone")).toBe(list);
  });
});
