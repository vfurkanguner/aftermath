import { expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { segmentParts } from "./segments";
import { segmentsByTask, turnTasks } from "./task-work";
import { workCounts } from "./work-counts";

let n = 0;
const tool = (name: string, input: unknown = {}, at?: number): PartView => ({ kind: "tool", toolCallId: `c${++n}`, name, input, output: "ok", isError: false, ...(at === undefined ? {} : { at }) });
const todos = (at: number, ...list: [string, string][]): PartView => tool("TodoWrite", { todos: list.map(([content, status]) => ({ content, status, activeForm: `${content}…` })) }, at);

test("each task has the work done while it was in progress, and its time", () => {
  const parts: PartView[] = [
    tool("Read"),
    todos(1_000, ["A", "in_progress"], ["B", "pending"]),
    tool("Grep"),
    { kind: "text", partId: "t", text: "Found it" },
    tool("Bash"),
    todos(39_000, ["A", "completed"], ["B", "in_progress"]),
    tool("Edit"),
  ];
  const plan = turnTasks(parts)!;
  expect(plan.tasks.map((t) => [t.content, t.status, t.spentMs, t.since])).toEqual([
    ["A", "completed", 38_000, null],
    ["B", "in_progress", null, 39_000],
  ]);
  const { rest, of } = segmentsByTask(segmentParts(parts), plan);
  const names = (list: readonly { index: number }[] | undefined) => (list ?? []).map((s) => s.index);
  expect(names(rest)).toEqual([0, 3]);
  expect(names(of.get(plan.tasks[0]!.key))).toEqual([2, 4]);
  expect(names(of.get(plan.tasks[1]!.key))).toEqual([6]);
});

test("work after the last task stays with it, and a removed task gives its work back", () => {
  const done = [todos(0, ["A", "in_progress"]), todos(5_000, ["A", "completed"]), tool("Bash")];
  const plan = turnTasks(done)!;
  expect(plan.ownerOf(2)).toBe(plan.tasks[0]!.key);
  const swapped = [todos(0, ["A", "in_progress"]), tool("Bash"), todos(1, ["X", "pending"], ["Y", "pending"])];
  expect(turnTasks(swapped)!.ownerOf(1)).toBeUndefined();
  expect(turnTasks([tool("Bash")])).toBeNull();
});

test("a reworded task keeps its time", () => {
  const plan = turnTasks([todos(0, ["A", "in_progress"], ["B", "pending"]), todos(4_000, ["A again", "completed"], ["B", "in_progress"])])!;
  expect(plan.tasks[0]).toMatchObject({ content: "A again", spentMs: 4_000 });
});

test("a run of steps counts its kinds, the most first", () => {
  expect(workCounts(segmentParts([tool("Read"), tool("Bash"), tool("Bash"), tool("TodoWrite")]))).toEqual([
    { icon: "terminal", count: 2 },
    { icon: "fileText", count: 1 },
  ]);
});

test("a list call that did not write this list keeps its row", () => {
  const parts = [tool("TaskUpdate", { taskId: "2", status: "completed" }), tool("TaskCreate", { subject: "New" }), tool("TaskList")];
  const { rest } = segmentsByTask(segmentParts(parts), turnTasks(parts)!);
  expect(rest.map((s) => s.index)).toEqual([0]);
});
