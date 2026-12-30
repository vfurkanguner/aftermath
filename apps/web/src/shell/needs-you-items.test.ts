import type { Project, Thread, ThreadMoveView } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { needsYouItems, withThere } from "./needs-you-items";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const ago = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
const thread = (id: string, over: object = {}): Thread =>
  ({ id, projectId: "p", title: id, agent: "claude", status: "idle", hidden: false, parentThreadId: null, createdAt: ago(9), updatedAt: ago(1), ...over }) as unknown as Thread;
const items = (...threads: Thread[]) => needsYouItems([{ project: { id: "p", name: "atlas" } as unknown as Project, threads }], NOW);
const card = (over: object) => ({ id: "c", title: "Card", column: "in_progress", attention: null, badge: null, ...over });

test("a request can be allowed from the list only when its whole call is there", () => {
  const waiting = { requestId: "r", kind: "approval", text: "Wants to push 3 commits" };
  const [whole] = items(thread("a", { status: "awaiting-approval", waiting: { ...waiting, detail: "git push" } }));
  expect(whole).toMatchObject({ text: "Wants to push 3 commits", action: "Allow", ask: { requestId: "r", detail: "git push" } });
  const [cut] = items(thread("a", { status: "awaiting-approval", waiting }));
  expect(cut).toMatchObject({ action: "Open" });
  expect(cut?.ask).toBeUndefined();
  // An older host does not say what it waits for.
  expect(items(thread("a", { status: "awaiting-approval" }))[0]).toMatchObject({ text: "Waiting for approval", action: "Open" });
});

test("questions, reviews and failures each have their own button; requests come first", () => {
  const list = items(
    thread("failed", { lastTurnErrored: true, updatedAt: ago(0) }),
    thread("held", { card: card({ column: "merge", held: true }) }),
    thread("tests", { card: card({ badge: "tests-failed" }), updatedAt: ago(3) }),
    thread("asks", { status: "awaiting-approval", waiting: { requestId: "r", kind: "question", text: "Which one?" }, updatedAt: ago(5) }),
  );
  expect(list.map((i) => [i.threadId, i.action, i.tone])).toEqual([
    ["asks", "Answer", "decide"],
    ["failed", "Open", "failed"],
    ["held", "Review", "review"],
    ["tests", "Open", "failed"],
  ]);
});

test("what runs, what is hidden and an error the owner marked done are not listed", () => {
  expect(
    items(
      thread("runs", { status: "running", card: card({ badge: "tests-failed" }) }),
      thread("hidden", { status: "awaiting-approval", hidden: true }),
      thread("done", { lastTurnErrored: true, triage: { state: "done", at: ago(0) } }),
      thread("quiet"),
    ),
  ).toEqual([]);
});

test("what a thread asks on another machine is listed like one here, until it is answered", () => {
  const moved = thread("cloud", { move: { state: "moved", peer: { name: "Trial", hostId: "h" } }, lastTurnErrored: true });
  const there = (over: object, answered: string[] = [], t = moved) =>
    needsYouItems(
      withThere([{ project: { id: "p", name: "atlas" } as unknown as Project, threads: [t] }], [{ moveId: "m", direction: "out", threadId: "cloud", state: "done", peer: { name: "Trial", hostId: "h" }, ...over } as unknown as ThreadMoveView], answered),
      NOW,
    );
  const asking = { away: { state: "asking", line: "Bash", waiting: { requestId: "r", kind: "approval", text: "Wants to push", detail: "git push" } } };
  expect(there(asking)[0]).toMatchObject({ threadId: "cloud", text: "Wants to push", action: "Allow", ask: { requestId: "r", detail: "git push" } });
  expect(there(asking, ["r"])).toEqual([]);
  // An older host says one line of it: nothing to allow from here.
  expect(there({ away: { state: "asking", line: "Which one?" } })[0]).toMatchObject({ text: "Which one?", action: "Open" });
  expect(there({ away: { state: "working", line: null } })).toEqual([]);
  expect(there({ away: { state: "done", line: "All done" } })).toEqual([]);
  expect(there({ away: { state: "failed", line: null } })[0]).toMatchObject({ tone: "failed", action: "Open" });
  // One that starts there waits for its agent to be signed in, not for the machine.
  const starting = thread("cloud", { move: { state: "moving", peer: { name: "Trial", hostId: "h" } } });
  expect(there({ state: "preparing", waits: "agent" }, [], starting)[0]).toMatchObject({ text: "Waits for you to connect its agent on Trial", action: "Open" });
  expect(there({ state: "preparing", waits: "host" }, [], starting)).toEqual([]);
});
