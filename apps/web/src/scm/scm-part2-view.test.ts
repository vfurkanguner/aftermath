import { parsePatch } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  appendLogPage,
  canCreatePr,
  checkOutcome,
  checksSummary,
  checksText,
  conflictCardText,
  conflictCount,
  conflictSideLabels,
  hasMarkers,
  landDraft,
  LogPager,
  linesOfRange,
  parseConflicts,
  prStateText,
  prStateTone,
  refChips,
  shownRefChips,
  splitMessage,
  resolveSegments,
  segmentPaths,
} from "./scm-part2-view";

/** Git panel part 2: the panel's pure helpers. */

const PATCH = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";

describe("linesOfRange", () => {
  it("maps a pierre range to the changed lines inside it", () => {
    const p = parsePatch(PATCH)!;
    expect(linesOfRange(p, { start: 1, side: "deletions", end: 3, endSide: "additions" })).toEqual({ old: [2], new: [2] });
    expect(linesOfRange(p, { start: 2, side: "additions", end: 2 })).toEqual({ old: [], new: [2] });
    expect(linesOfRange(p, { start: 2, end: 2 })).toEqual({ old: [], new: [2] });
  });
});

const CONFLICT = "top\n<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature\nmid\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> feature\nend\n";

describe("conflict regions", () => {
  it("parses regions (diff3 too) and resolves each as chosen", () => {
    const s = parseConflicts(CONFLICT);
    expect(conflictCount(s)).toBe(2);
    expect(resolveSegments(s, ["ours", "theirs"])).toBe("top\nours 1\nours 2\nmid\nc\nend\n");
    expect(resolveSegments(s, ["both", "ours"])).toBe("top\nours 1\nours 2\ntheirs\nmid\na\nend\n");
    // Unchosen keeps its markers, so nothing is lost.
    const kept = resolveSegments(s, [null, "theirs"]);
    expect(kept).toContain("<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature");
    expect(hasMarkers(kept)).toBe(true);
    expect(hasMarkers(resolveSegments(s, ["ours", "ours"]))).toBe(false);
  });

  it("leaves an unclosed marker as text", () => {
    const s = parseConflicts("<<<<<<< x\nno end\n");
    expect(conflictCount(s)).toBe(0);
    expect(resolveSegments(s, [])).toBe("<<<<<<< x\nno end\n");
  });

  it("writes the agent's card", () => {
    const c = conflictCardText({ operation: "merge", otherSha: "abcdef1234", otherLabel: "Merge branch 'feature'", branch: "main", files: [{ path: "a.ts" }] });
    expect(c.title).toBe("Resolve conflicts: Merge branch 'feature' into main");
    expect(c.description).toContain("- `a.ts`");
    expect(c.description).toContain("git merge abcdef1234");
    expect(c.description).toContain("The project checkout stopped on a merge conflict");
  });

  it("names the card worktree when the panel's target is a card", () => {
    const state = { operation: "rebase", otherSha: null, otherLabel: null, branch: "feat", files: [{ path: "a.ts" }] };
    const c = conflictCardText(state, { kind: "card", title: "Add login" });
    expect(c.description).toContain("The worktree of card “Add login” stopped on a rebase conflict");
    expect(c.description).not.toContain("project checkout");
    expect(conflictCardText(state, { kind: "card", title: null }).description).toContain("A card's worktree stopped");
  });

  it("labels the sides by operation: a rebase's ours is the upstream", () => {
    expect(conflictSideLabels("rebase")).toEqual({ takeOurs: "Keep upstream", takeTheirs: "Keep my commit", ours: "Upstream", theirs: "My commit" });
    expect(conflictSideLabels("merge").takeOurs).toBe("Take ours");
    expect(conflictSideLabels(null).theirs).toBe("Theirs");
  });
});

describe("commit box draft", () => {
  it("fills an empty box and asks before replacing text typed while drafting", () => {
    expect(landDraft("  ", "Fix it")).toEqual({ fill: "Fix it" });
    expect(landDraft("typed meanwhile", "Fix it")).toEqual({ confirm: "Fix it" });
  });
});

describe("history paging", () => {
  type Row = { sha: string };
  const deferred = () => {
    let resolve!: (v: { ok: true; commits: Row[]; hasMore: boolean }) => void;
    const promise = new Promise<{ ok: true; commits: Row[]; hasMore: boolean }>((r) => (resolve = r));
    return { promise, resolve };
  };
  const harness = () => {
    const calls: Array<{ skip: number; d: ReturnType<typeof deferred> }> = [];
    let rows: ReadonlyArray<Row> = [];
    const pager = new LogPager<Row>(
      (skip) => {
        const d = deferred();
        calls.push({ skip, d });
        return d.promise;
      },
      (u) => {
        if ("rows" in u) rows = u.rows(rows);
      },
    );
    return { pager, calls, rows: () => rows.map((r) => r.sha) };
  };
  const page = (...shas: string[]) => ({ ok: true as const, commits: shas.map((sha) => ({ sha })), hasMore: true });

  it("a reset while a page loads is not dropped, and the old answer is ignored", async () => {
    const h = harness();
    const first = h.pager.reset();
    h.calls[0]?.d.resolve(page("a1", "a2"));
    await first;
    const more = h.pager.more(); // the old target's next page, still in flight…
    const reset = h.pager.reset(); // …when the target changes
    expect(h.calls.map((c) => c.skip)).toEqual([0, 2, 0]);
    h.calls[2]?.d.resolve(page("b1"));
    await reset;
    h.calls[1]?.d.resolve(page("a3"));
    await more;
    expect(h.rows()).toEqual(["b1"]);
  });

  it("pages only after the first page landed, one at a time, without duplicate shas", async () => {
    const h = harness();
    const first = h.pager.reset();
    await h.pager.more(); // first page not in yet: nothing asked
    expect(h.calls).toHaveLength(1);
    h.calls[0]?.d.resolve(page("a", "b"));
    await first;
    const more = h.pager.more();
    await h.pager.more(); // one already running
    expect(h.calls.map((c) => c.skip)).toEqual([0, 2]);
    h.calls[1]?.d.resolve(page("b", "c")); // history moved: "b" again
    await more;
    expect(h.rows()).toEqual(["a", "b", "c"]);
    expect(appendLogPage([{ sha: "x" }], [{ sha: "x" }]).map((r) => r.sha)).toEqual(["x"]);
  });
});

describe("PR copy", () => {
  const pr = {
    state: "pr" as const,
    branch: "f",
    number: 1,
    url: "u",
    title: "t",
    prState: "OPEN",
    isDraft: false,
    reviewDecision: "",
    mergeable: "",
    mergeStateStatus: "",
    headRefOid: "",
    baseRefName: "main",
    checks: [
      { name: "a", bucket: "pass", link: "", workflow: "" },
      { name: "b", bucket: "pending", link: "", workflow: "" },
    ],
  };
  it("summarises state and checks", () => {
    expect(prStateText(pr)).toBe("Open");
    expect(prStateText({ ...pr, prState: "MERGED" })).toBe("Merged");
    expect(prStateText({ ...pr, isDraft: true })).toBe("Draft");
    expect(checksText(checksSummary(pr))).toBe("1 running");
    expect(checksText(checksSummary({ ...pr, checks: [{ name: "x", bucket: "fail", link: "", workflow: "" }] }))).toBe("1 failing");
    expect(checksText(checksSummary({ ...pr, checks: [] }))).toBe("No checks");
    expect(checksText(checksSummary({ ...pr, checks: [], checksUnavailable: true }))).toBe("Checks unavailable");
  });
  it("UI 2: the state badge's tone and each check's outcome", () => {
    expect(prStateTone(pr)).toBe("info");
    expect(prStateTone({ ...pr, prState: "MERGED" })).toBe("success");
    expect(prStateTone({ ...pr, prState: "CLOSED" })).toBe("danger");
    expect(prStateTone({ ...pr, isDraft: true })).toBe("neutral");
    expect(prStateTone({ ...pr, reviewDecision: "CHANGES_REQUESTED" })).toBe("warning");
    expect(["pass", "success", "fail", "cancel", "pending", "skipping"].map(checkOutcome)).toEqual([
      "pass",
      "pass",
      "fail",
      "fail",
      "pending",
      "skipped",
    ]);
  });
  it("Create is off while busy, read-only or untitled", () => {
    expect(canCreatePr({ busy: false, readOnly: false, title: "T" })).toBe(true);
    expect(canCreatePr({ busy: false, readOnly: true, title: "T" })).toBe(false);
    expect(canCreatePr({ busy: true, readOnly: false, title: "T" })).toBe(false);
    expect(canCreatePr({ busy: false, readOnly: false, title: "  " })).toBe(false);
  });
});

describe("graph rows", () => {
  it("draws straight and curved segments", () => {
    const paths = segmentPaths([{ from: 0, to: 0, color: 0 }], [{ from: 0, to: 1, color: 1 }]);
    expect(paths[0]?.d).toBe("M6 0V16");
    expect(paths[1]?.d).toMatch(/^M6 16C/);
  });
  it("turns %D into chips", () => {
    expect(refChips("HEAD -> main, origin/main, origin/HEAD, tag: v1")).toEqual([
      { name: "main", head: true, tag: false, remote: false },
      { name: "origin/main", head: false, tag: false, remote: true },
      { name: "v1", head: false, tag: true, remote: false },
    ]);
  });
  it("tells a local branch with a slash from a remote one by the repository's remotes", () => {
    expect(refChips("team/x, origin/team/x", ["origin"]).map((c) => [c.name, c.remote])).toEqual([
      ["team/x", false],
      ["origin/team/x", true],
    ]);
  });
});

describe("shownRefChips", () => {
  it("drops a remote ref when its local branch is on the row, keeps a lone one, puts HEAD first", () => {
    expect(shownRefChips("origin/main, HEAD -> main, tag: v1", ["origin"]).map((c) => c.name)).toEqual(["main", "v1"]);
    expect(shownRefChips("origin/feat", ["origin"]).map((c) => c.name)).toEqual(["origin/feat"]);
    expect(shownRefChips("team/x, origin/team/x", ["origin"]).map((c) => c.name)).toEqual(["team/x"]);
  });
});

describe("splitMessage", () => {
  it("keeps the subject, drops Co-authored-by trailers from the body and names the co-authors", () => {
    expect(splitMessage("Lane drags\n\nPass keepFilter.\n\nCo-authored-by: Furkan <f@x>\nco-authored-by: Furkan <f@x>")).toEqual({
      subject: "Lane drags",
      body: "Pass keepFilter.",
      coAuthors: ["Furkan"],
    });
    expect(splitMessage("one line")).toEqual({ subject: "one line", body: "", coAuthors: [] });
  });
});
