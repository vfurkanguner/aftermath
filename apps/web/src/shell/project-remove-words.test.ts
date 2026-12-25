import { expect, test } from "vite-plus/test";
import { removedTasksLine, removeProjectLines } from "./project-remove-words";

test("says what is deleted, and what cannot be kept", () => {
  expect(removeProjectLines({ cards: 12, threads: 15, movable: 12, keep: false })).toEqual({ kept: null, deleted: "Its 15 threads and 12 cards are deleted", canKeep: true });
  expect(removeProjectLines({ cards: 12, threads: 15, movable: 12, keep: true })).toEqual({
    kept: "12 threads move to Daily threads",
    deleted: "Its 3 threads and 12 cards are deleted: those threads belong to the project",
    canKeep: true,
  });
  expect(removeProjectLines({ cards: 0, threads: 1, movable: 1, keep: true })).toEqual({ kept: "1 thread moves to Daily threads", deleted: null, canKeep: true });
  expect(removeProjectLines({ cards: null, threads: 1, movable: 0, keep: true })).toEqual({ kept: null, deleted: "Its 1 thread and cards are deleted", canKeep: false });
  expect(removeProjectLines({ cards: 1, threads: 0, movable: 0, keep: false }).deleted).toBe("Its 1 card is deleted");
});

test("names the scheduled tasks that go with it", () => {
  expect(removedTasksLine(0)).toBeNull();
  expect(removedTasksLine(1)).toBe("Its scheduled task is deleted");
  expect(removedTasksLine(3)).toBe("Its 3 scheduled tasks are deleted");
});
