import type { ScmBranchHeader, ScmEntry } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  agoText,
  avatarIndex,
  errorText,
  groupsOf,
  headerText,
  initialOf,
  pathsOf,
  pushLabel,
  rowBadge,
  splitPath,
  stagedCount,
  switchConfirmText,
} from "./scm-view";

/** Git panel §8: the panel's groups and copy (pure). */

const e = (path: string, x: string, y: string, kind: ScmEntry["kind"] = "ordinary", origPath?: string): ScmEntry => ({
  path,
  x,
  y,
  kind,
  submodule: false,
  ...(origPath === undefined ? {} : { origPath }),
});

const H: ScmBranchHeader = { oid: "a".repeat(40), branch: "main", upstream: "origin/main", ahead: 0, behind: 0, upstreamGone: false };

test("groups: a file staged and edited again is in both; untracked and conflicts apart; order fixed", () => {
  const groups = groupsOf([e("z.ts", "M", "M"), e("a.ts", ".", "M"), e("n.ts", "?", "?", "untracked"), e("c.ts", "U", "U", "unmerged")]);
  expect(groups.map((g) => [g.id, g.rows.map((r) => `${r.letter}${r.entry.path}`)])).toEqual([
    ["conflicts", ["Uc.ts"]],
    ["staged", ["Mz.ts"]],
    ["changes", ["Ma.ts", "Mz.ts"]],
    ["untracked", ["?n.ts"]],
  ]);
  expect(stagedCount([e("z.ts", "M", "M"), e("n.ts", "?", "?", "untracked"), e("c.ts", "U", "U", "unmerged")])).toBe(1);
});

test("a staged rename unstages both of its paths", () => {
  const [staged] = groupsOf([e("new.ts", "R", ".", "renamed", "old.ts")]);
  const row = staged?.rows[0];
  expect(row === undefined ? [] : pathsOf(row)).toEqual(["new.ts", "old.ts"]);
});

test("header and push label", () => {
  expect(headerText(H)).toBe("main → origin/main");
  expect(headerText({ ...H, ahead: 2, behind: 1 })).toBe("main → origin/main ↑2 ↓1");
  expect(headerText({ ...H, upstream: null })).toBe("main · not published");
  expect(headerText({ ...H, oid: null })).toBe("main · no commits yet");
  expect(headerText({ ...H, branch: null })).toBe("detached at aaaaaaa");
  expect(pushLabel(H)).toBe("Push");
  expect(pushLabel({ ...H, upstream: null })).toBe("Publish");
});

test("copy", () => {
  expect(errorText({ _tag: "ScmRefused", reason: "agent-running", message: "Stop it" })).toBe("Stop it");
  expect(errorText({ _tag: "Disconnected" })).toBe("Not connected to Aftermath");
  expect(errorText(null)).toBe("Something went wrong");
  expect(switchConfirmText(1, "main")).toBe("1 card is queued to land on main. They will wait until you switch back.");
  expect(agoText(1_000, 31_000)).toBe("30 s ago");
  expect(agoText(0, 5 * 60_000)).toBe("5 min ago");
});

test("UI 2: the merge-changes group keeps its id; its title says what it is", () => {
  const [g] = groupsOf([e("c.ts", "U", "U", "unmerged")]);
  expect(g?.title).toBe("Merge changes");
});

test("UI 2: a row's badge: git's letter and tone; untracked is U, a conflict !", () => {
  const groups = groupsOf([e("m.ts", "M", "D"), e("n.ts", "?", "?", "untracked"), e("c.ts", "U", "U", "unmerged"), e("r.ts", "R", ".", "renamed", "o.ts"), e("a.ts", "A", ".")]);
  const badges = groups.flatMap((g) => g.rows.map((r) => `${g.id}:${r.entry.path}:${rowBadge(r).letter}:${rowBadge(r).tone}`));
  expect(badges).toEqual([
    "conflicts:c.ts:!:danger",
    "staged:a.ts:A:success",
    "staged:m.ts:M:warning",
    "staged:r.ts:R:info",
    "changes:m.ts:D:danger",
    "untracked:n.ts:U:success",
  ]);
  expect(rowBadge(groups[0]!.rows[0]!).label).toBe("Conflict");
});

test("UI 2: a path splits into its dimmed folder and its name", () => {
  expect(splitPath("src/scm/app.ts")).toEqual({ dir: "src/scm/", name: "app.ts" });
  expect(splitPath("README.md")).toEqual({ dir: "", name: "README.md" });
  expect(splitPath("vendor/lib/")).toEqual({ dir: "vendor/", name: "lib/" });
});

test("UI 2: the history's avatar: one initial and a stable colour", () => {
  expect(initialOf("owner")).toBe("O");
  expect(initialOf("  élodie")).toBe("É");
  expect(initialOf("")).toBe("?");
  expect(avatarIndex("Owner")).toBe(avatarIndex("Owner"));
  expect(avatarIndex("Owner")).toBeGreaterThanOrEqual(1);
  expect(avatarIndex("Owner")).toBeLessThanOrEqual(7);
});
