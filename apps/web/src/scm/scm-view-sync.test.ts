import type { ScmBranchHeader } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { behindText, offlineHost, offlineText, syncAction, whenText } from "./scm-view";

/** The Git page's header button, its two banners, and its times (pure). */

const h: ScmBranchHeader = { branch: "main", oid: "abc", upstream: "origin/main", upstreamGone: false, ahead: 0, behind: 0 };

describe("the header's third button", () => {
  const say = (over: Partial<ScmBranchHeader>, at: Partial<Parameters<typeof syncAction>[1]> = {}) => {
    const a = syncAction({ ...h, ...over }, { pushFailed: false, offline: false, fetched: "fetched 3 min ago", ...at });
    return [a.kind, a.title, a.sub, a.up, a.down];
  };
  it("is the branch's next step", () => {
    expect(say({})).toEqual(["fetch", "Fetch origin", "Fetched 3 min ago", 0, 0]);
    expect(say({ ahead: 2 })).toEqual(["push", "Push origin", "Fetched 3 min ago", 2, 0]);
    expect(say({ behind: 3 })).toEqual(["pull", "Pull origin", "3 new commits", 0, 3]);
    expect(say({ ahead: 2, behind: 3 })).toEqual(["pull", "Pull origin", "3 new commits", 0, 3]);
    expect(say({ upstream: null })).toEqual(["publish", "Publish branch", "Only on this Mac", 0, 0]);
    expect(say({ ahead: 2, behind: 3 }, { pushFailed: true })).toEqual(["push", "Push origin", "Last push failed", 2, 0]);
    expect(say({ ahead: 2 }, { offline: true })).toEqual(["push", "Push origin", "Can’t reach origin", 2, 0]);
    expect(say({ ahead: 2 }, { operation: "merge" })).toEqual(["merge", "Merge in progress", "Finish it to push", 0, 0]);
    expect(say({ branch: null })[0]).toBe("none");
    expect(say({ oid: null })[0]).toBe("none");
  });
  it("writes the two banners", () => {
    expect(behindText({ ...h, ahead: 2, behind: 3 })).toEqual({ title: "Origin has 3 commits you don’t have", text: "Pull them first, then your 2 commits go on top." });
    expect(behindText({ ...h, ahead: 1, behind: 1 })).toEqual({ title: "Origin has 1 commit you don’t have", text: "Pull it first, then your commit goes on top." });
    expect(offlineText("github.com", 2)).toEqual({ title: "Can’t reach github.com", text: "Your 2 commits are safe on this Mac. Aftermath tries again when you are back online." });
    expect(offlineText("", 0).title).toBe("Can’t reach the remote");
  });
});

it("finds the host git could not reach, and nothing in other failures", () => {
  expect(offlineHost("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com")).toBe("github.com");
  expect(offlineHost("ssh: Could not resolve hostname github.com: nodename nor servname provided")).toBe("github.com");
  expect(offlineHost("Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server")).toBe("127.0.0.1");
  expect(offlineHost("ssh: connect to host gitlab.com port 22: Network is unreachable")).toBe("gitlab.com");
  expect(offlineHost("fatal: Authentication failed for 'https://github.com/a/b.git/'")).toBeNull();
  expect(offlineHost("The remote has commits you don't have — Pull first")).toBeNull();
});

it("says when, in words", () => {
  const now = new Date(2026, 0, 30, 12).getTime();
  expect([0, 20 / 60, 1, 2, 30, 72, 8 * 24, 21 * 24].map((n) => whenText(now - n * 3_600_000, now))).toEqual([
    "just now",
    "20 min ago",
    "1 hour ago",
    "2 hours ago",
    "yesterday",
    "3 days ago",
    "last week",
    "3 weeks ago",
  ]);
});
