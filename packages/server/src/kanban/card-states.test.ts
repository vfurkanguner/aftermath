import type { Thread, Workspace } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { applyCardStates, type CardChatState, cardStatesKey, projectsWithCardChats } from "./card-states.js";

const thread = (id: string, cardId?: string): Thread =>
  ({
    id,
    ...(cardId === undefined ? {} : { card: { id: cardId, title: "T", column: "review", attention: null } }),
  }) as unknown as Thread;

const workspace = (projects: Record<string, ReadonlyArray<Thread>>): Workspace =>
  ({
    projects: Object.entries(projects).map(([id, threads]) => ({ project: { id }, threads })),
  }) as unknown as Workspace;

const fresh = { column: "review", title: "T", attention: null } as const;
const reviewing: CardChatState = { badge: "reviewing", queuePosition: null, liveKind: "review", ...fresh };

test("a card chat carries its card's board state; other threads and unknown cards are untouched", () => {
  const plain = thread("plain");
  const unknown = thread("u", "gone");
  const w = workspace({ p1: [plain, thread("child", "c1"), unknown], p2: [thread("other")] });
  const out = applyCardStates(w, (projectId, cardId) => (projectId === "p1" && cardId === "c1" ? reviewing : undefined));
  const [p1, p2] = out.projects;
  expect(p1?.threads[0]).toBe(plain);
  expect(p1?.threads[1]?.card).toEqual({ id: "c1", ...reviewing });
  expect(p1?.threads[2]).toBe(unknown);
  // A project with no card chat is the same object: nothing read, nothing rebuilt.
  expect(p2).toBe(w.projects[1]);
});

test("only projects with a card chat are read", () => {
  expect(projectsWithCardChats(workspace({ p1: [thread("a")], p2: [thread("b", "c")] }))).toEqual(["p2"]);
});

test("the change key moves with a card chat's state only", () => {
  const w = workspace({ p1: [thread("a"), thread("child", "c1")] });
  const queued = (n: number) => applyCardStates(w, () => ({ badge: "queued", queuePosition: n, liveKind: "review", ...fresh }));
  expect(cardStatesKey(queued(1))).toBe(cardStatesKey(queued(1)));
  expect(cardStatesKey(queued(1))).not.toBe(cardStatesKey(queued(2)));
  expect(cardStatesKey(applyCardStates(w, () => reviewing))).not.toBe(cardStatesKey(queued(1)));
});

test("a moved card's chat gets the new column from the same row as its badge, not the stale snapshot", () => {
  // The thread snapshot still says Review (not republished on the move); the card is in Test.
  const w = workspace({ p1: [thread("child", "c1")] });
  const out = applyCardStates(w, () => ({
    badge: "test-error",
    queuePosition: null,
    liveKind: null,
    column: "test",
    title: "T2",
    attention: "test-error",
  }));
  expect(out.projects[0]?.threads[0]?.card).toMatchObject({ column: "test", title: "T2", attention: "test-error", badge: "test-error" });
  // A move alone (same badge) changes the key, so a board tick republishes it.
  const moved = (column: string) =>
    applyCardStates(w, () => ({ badge: null, queuePosition: null, liveKind: null, column, title: "T", attention: null }));
  expect(cardStatesKey(moved("review"))).not.toBe(cardStatesKey(moved("test")));
});
