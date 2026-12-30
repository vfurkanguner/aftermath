import type { ThreadPull, ThreadPulls } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { canTakeBack, headline, isOver, mergeLabel, standing } from "./pulls-words";

const pull = (name: string, over: Partial<ThreadPull> = {}): ThreadPull => ({ repoId: name, name, number: 1, url: "", state: "passed", passed: 3, total: 3, note: "", fixing: false, unpushed: false, mergedAt: null, back: null, ...over });
const set = (pulls: ThreadPull[], over: Partial<ThreadPulls> = {}): ThreadPulls => ({ together: true, asks: false, pulls, ...over });
const said = (s: ThreadPulls) => [headline(s), ...s.pulls.map((p) => standing(p, s))];

test("each state in words", () => {
  expect(said(set([pull("api"), pull("web", { state: "checking", total: 5 })]))).toEqual(["Both are open. They merge together when the checks pass.", "Passed, waits for web", "3 of 5 checks passed"]);
  expect(said(set([pull("api"), pull("web", { state: "failed", note: "photo" })]))).toEqual(["Both are open. A check failed in web, so nothing is merged yet.", "Passed, waits for web", "Check failed: photo"]);
  const merged = set([pull("api", { state: "merged", mergedAt: 0 }), pull("web", { state: "merged", mergedAt: 61_000 })]);
  expect(said(merged)).toEqual(["Both are merged.", "Merged first", "Merged 1 minute later"]);
  expect(isOver(merged)).toBe(true);
  expect(headline({ ...set([pull("api")]), more: ["web"] })).toBe("The pull request is open. web changed too and has no pull request yet, so nothing merges.");
  const half = set([pull("api", { state: "merged", mergedAt: 0 }), pull("web", { state: "conflict", note: "src/api.ts" })]);
  expect(said(half)).toEqual(["api is merged, but web no longer fits. Someone else changed the same lines.", "Merged first", "Conflict in src/api.ts"]);
  expect(canTakeBack(half).map((p) => p.name)).toEqual(["api"]);
  const back = set([{ ...half.pulls[0]!, back: { number: 9, url: "", merged: false } }, half.pulls[1]!]);
  expect(said(back).slice(0, 2)).toEqual(["api is being taken back.", "Taken back once #9 merges"]);
  expect([isOver(back), canTakeBack(back).length]).toEqual([false, 0]);
});

test("without checks, on their own, and one alone", () => {
  const none = set([pull("api", { total: 0 }), pull("web")], { asks: true });
  expect(said(none)).toEqual(["Both are open. Not every one has checks, so you say when they merge.", "Has no checks", "Passed"]);
  expect(mergeLabel(none)).toBe("Merge both");
  expect(headline(set([pull("api"), pull("web")], { together: false }))).toBe("Both are open.");
  expect(headline(set([pull("api", { state: "merged", mergedAt: 1 })], { together: false }))).toBe("The pull request is merged.");
  expect(standing(pull("web", { unpushed: true }), none)).toBe("The thread's newest changes are not in it");
  expect(headline(set([pull("a", { state: "merged", mergedAt: 1 }), pull("b", { state: "closed", url: "https://github.com/o/b/pull/1" }), pull("c")]))).toBe("a is merged, but b was closed on GitHub.");
});
