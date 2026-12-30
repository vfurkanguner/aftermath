import { expect, test } from "vite-plus/test";
import { addLeaving, arrivedOf, inQueue, type Leaving, leavingOf, markLeaving, removeLeaving, settleLeaving } from "./leaving";
import { reachingWords } from "./moves";

const message = (id: string, text: string, more: Partial<Leaving> = {}): Leaving => ({ id, text, attachments: [], queued: false, turnsBefore: 1, queueBefore: [], sameBefore: 0, ...more });
const ids = (arrivals: ReturnType<typeof arrivedOf>): string[] => arrivals.map((a) => a.id);

test("a message is there once a turn after it was sent, or the queue, carries it", () => {
  const sent = [message("a", "go on")];
  // The same words said before are not it.
  expect(ids(arrivedOf(sent, ["go on"], []))).toEqual([]);
  expect(ids(arrivedOf(sent, ["go on", "go on"], []))).toEqual(["a"]);
  expect(ids(arrivedOf(sent, ["go on"], [{ id: "q", text: "go on" }]))).toEqual(["a"]);
  expect(ids(arrivedOf([message("a", "go on", { queueBefore: ["q"] })], [], [{ id: "q", text: "go on" }]))).toEqual([]);
});

test("the same words sent twice arrive one by one", () => {
  const sent = [message("a", "go on"), message("b", "go on")];
  expect(ids(arrivedOf(sent, ["hi", "go on"], []))).toEqual(["a"]);
  expect(ids(arrivedOf(sent, ["hi", "go on"], [{ id: "q", text: "go on" }]))).toEqual(["a", "b"]);
});

test("kept per thread, in order, until removed", () => {
  const { id: _, ...fields } = message("", "one");
  const one = addLeaving("t", fields);
  const two = addLeaving("t", { ...fields, text: "two" });
  expect(leavingOf("t").map((m) => m.text)).toEqual(["one", "two"]);
  expect(leavingOf("other")).toEqual([]);
  removeLeaving("t", [one]);
  expect(leavingOf("t").map((m) => m.text)).toEqual(["two"]);
  removeLeaving("t", [two]);
  expect(leavingOf("t")).toEqual([]);
});

test("what stood for one never stands for the same words sent after it", () => {
  const { id: _, ...fields } = message("", "go on");
  const [one, two] = [addLeaving("s", fields), addLeaving("s", fields)];
  const look = (turns: string[], queue: { id: string; text: string }[]): string[] => {
    const arrived = arrivedOf(leavingOf("s"), turns, queue);
    settleLeaving("s", arrived);
    return ids(arrived);
  };
  // The first waits in the queue there, then runs: neither is the second.
  expect(look(["hi"], [{ id: "q", text: "go on" }])).toEqual([one]);
  expect(look(["hi"], [{ id: "q", text: "go on" }])).toEqual([]);
  expect(look(["hi", "go on"], [])).toEqual([]);
  expect(look(["hi", "go on", "go on"], [])).toEqual([two]);

  const [three, four] = [addLeaving("s", fields), addLeaving("s", fields)];
  expect(look(["hi", "go on"], [])).toEqual([three]);
  expect(look(["hi", "go on"], [])).toEqual([]);
  expect(look(["hi", "go on", "go on"], [])).toEqual([four]);
  expect(leavingOf("s")).toEqual([]);

  // The same words waited there already when it was sent.
  const five = addLeaving("s", { ...fields, queueBefore: ["q"], sameBefore: 1 });
  expect(look(["hi", "go on"], [])).toEqual([]);
  expect(look(["hi", "go on", "go on"], [])).toEqual([five]);
});

test("one that did not get there keeps its place when the same words sent after it do", () => {
  const { id: _, ...fields } = message("", "[Image #1]");
  const [one, two] = [addLeaving("f", fields), addLeaving("f", fields)];
  markLeaving("f", one, { reason: "offline" });
  const look = (turns: string[]): string[] => {
    const arrived = arrivedOf(leavingOf("f"), turns, []);
    settleLeaving("f", arrived);
    return ids(arrived);
  };
  expect(look(["hi", "[Image #1]"])).toEqual([two]);
  expect(look(["hi", "[Image #1]"])).toEqual([]);
  expect(leavingOf("f")).toMatchObject([{ id: one, failed: { reason: "offline" } }]);
  // It did get there after all, its answer lost.
  expect(look(["hi", "[Image #1]", "[Image #1]"])).toEqual([one]);
  // Taken back once, whoever asks.
  const three = addLeaving("f", fields);
  expect([removeLeaving("f", [three]), removeLeaving("f", [three])]).toEqual([true, false]);
});

test("a message that takes long says what it waits for", () => {
  const cloud = (state: "asleep" | "waking" | "running") => ({ kind: "cloud" as const, name: "Trial", cloud: { state, detail: null, limitsReached: [] } });
  expect(reachingWords(cloud("asleep"))).toBe("Waking Aftermath Cloud. This can take a few minutes");
  expect(reachingWords(cloud("waking"))).toBe("Waking Aftermath Cloud. This can take a few minutes");
  expect(reachingWords(cloud("running"))).toBe("Reaching Aftermath Cloud");
  expect(reachingWords({ kind: "mac", name: "Studio" })).toBe("Reaching Studio");
  expect(reachingWords(undefined)).toBe("Reaching the machine");
});

test("what waits for a machine that wakes shows with the queue; one behind another does too", () => {
  const { id: _first, ...plain } = message("", "one");
  const first = addLeaving("wakes", plain);
  addLeaving("wakes", { ...plain, text: "two" });
  const shown = (waking: boolean): boolean[] => leavingOf("wakes").map((m) => inQueue(m, waking));
  expect(shown(true)).toEqual([true, true]);
  expect(shown(false)).toEqual([false, true]);
  // Why it was not sent is read in the chat.
  markLeaving("wakes", first, { reason: "No hours left." });
  expect(shown(true)).toEqual([false, true]);
  // One sent after a failed one is not behind it.
  removeLeaving("wakes", [leavingOf("wakes")[1]!.id]);
  addLeaving("wakes", { ...plain, text: "three" });
  expect(shown(false)).toEqual([false, false]);
});
