import { describe, expect, test } from "vite-plus/test";
import { draftRepos } from "./draft-repos";
import { lastChange, pickedAtFirst } from "./new-project-store";
import { changedRepos } from "./undo-turn";

const NOW = Date.UTC(2026, 11, 29);
const DAY = 24 * 60 * 60 * 1000;
const found = (path: string, days: number) => ({ name: path, path, remote: null, changedAt: NOW - days * DAY });

describe("a folder of repositories", () => {
  test("the ones in use are picked, an old one says when it last changed", () => {
    const repos = [found("web", 1), found("api", 300), found("old-shop", 800)];
    expect(pickedAtFirst(repos, NOW, 12)).toEqual(["web", "api"]);
    expect(pickedAtFirst(repos, NOW, 1)).toEqual(["web"]);
    expect(lastChange(repos[1]!.changedAt, NOW)).toBeNull();
    expect(lastChange(repos[2]!.changedAt, NOW)).toBe("Last change 2 years ago");
    expect(lastChange(NOW - 400 * DAY, NOW)).toBe("Last change a year ago");
  });
  test("with none in use the newest is", () => {
    expect(pickedAtFirst([found("a", 500), found("b", 900)], NOW, 12)).toEqual(["a"]);
  });
});

describe("a new thread's repositories", () => {
  const repos = [
    { id: "p", name: "web" },
    { id: "r1", name: "api" },
    { id: "r2", name: "app" },
  ];
  test("all of them, less those taken out and those whose folder is gone; the project's own always", () => {
    expect(draftRepos("p", repos, [], []).map((r) => r.picked)).toEqual([true, true, true]);
    const read = [
      { id: "p", branch: "main", missing: false },
      { id: "r2", branch: null, missing: true },
    ];
    const now = draftRepos("p", repos, read, ["r1", "p"]);
    expect(now.map((r) => r.picked)).toEqual([true, false, false]);
    expect(now[0]).toMatchObject({ own: true, branch: "main" });
    expect(now[2]?.missing).toBe(true);
  });
});

test("a turn's files by repository; one that names none is in the project's own", () => {
  const repos = [
    { id: "p", name: "web" },
    { id: "r1", name: "api" },
    { id: "r2", name: "app" },
  ];
  expect(changedRepos([{}, { repo: "p" }, { repo: "r1" }], repos)).toEqual([
    { id: "p", name: "web", files: 2 },
    { id: "r1", name: "api", files: 1 },
  ]);
  expect(changedRepos([{}], [])).toEqual([]);
});
