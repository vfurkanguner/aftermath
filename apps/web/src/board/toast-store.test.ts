import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/** `UndoStart`'s reply, set per test. */
let reply: { ok: true } | { ok: false; error: unknown } = { ok: true };
vi.mock("@/data/connection", () => ({ call: async () => reply }));

const { dismissToast, pushNoticeToast, pushStartToast, toastsView, undoStartToast } = await import("./toast-store");
type StartToast = import("./toast-store").StartToast;

const start = (runId: string): StartToast => {
  const t = toastsView().shown.find((x) => x.id === runId);
  if (t === undefined || t.kind !== "start") throw new Error(`no start toast ${runId}`);
  return t;
};

beforeEach(() => {
  vi.useFakeTimers();
  reply = { ok: true };
});
afterEach(() => {
  for (const t of toastsView().shown) dismissToast(t.id);
  vi.useRealTimers();
});

test("a start toast carries its verb and title apart, and keeps the whole sentence", () => {
  const before = performance.now();
  pushStartToast({ cardId: "c1", runId: "r1", title: "Thread: background subagents", queued: false, undoMs: 5_000 });
  const t = start("r1");
  expect(t.verb).toBe("Starting");
  expect(t.title).toBe("Thread: background subagents");
  expect(t.text).toBe("Starting “Thread: background subagents”…");
  expect(t.undoMs).toBe(5_000);
  expect(t.deadline).toBeGreaterThanOrEqual(before + 5_000);
  expect(t.secondsLeft).toBe(5);
});

test("queued and test starts say Queued and Testing", () => {
  pushStartToast({ cardId: "c1", runId: "q", title: "a", queued: true, undoMs: 5_000 });
  pushStartToast({ cardId: "c2", runId: "t", title: "b", queued: false, undoMs: 5_000, test: true });
  expect([start("q").verb, start("q").text]).toEqual(["Queued", "Queued “a”…"]);
  expect([start("t").verb, start("t").text]).toEqual(["Testing", "Testing “b”…"]);
});

test("a start with no undo window (Resume) has undoMs 0 and is not undoable", () => {
  pushStartToast({ cardId: "c1", runId: "r", title: "a", queued: false, undoMs: 0 });
  expect(start("r").undoMs).toBe(0);
  expect(start("r").undoable).toBe(false);
});

test("the deadline stays put while the seconds count down", () => {
  pushStartToast({ cardId: "c1", runId: "r", title: "a", queued: false, undoMs: 3_000 });
  const { deadline } = start("r");
  vi.advanceTimersByTime(1_000);
  expect(start("r").secondsLeft).toBe(2);
  expect(start("r").deadline).toBe(deadline);
});

test("Undo too late: the verb stands alone as Already started, with no title", async () => {
  reply = { ok: false, error: { _tag: "UndoExpired" } };
  pushStartToast({ cardId: "c1", runId: "r", title: "a", queued: false, undoMs: 3_000 });
  await undoStartToast("r");
  const t = start("r");
  expect([t.phase, t.verb, t.title, t.text, t.secondsLeft]).toEqual(["expired", "Already started", "", "Already started", 0]);
});

test("Undo failed: the verb stands alone as Could not undo, the window stays open", async () => {
  reply = { ok: false, error: { _tag: "Disconnected" } };
  pushStartToast({ cardId: "c1", runId: "r", title: "a", queued: false, undoMs: 3_000 });
  await undoStartToast("r");
  const t = start("r");
  expect([t.phase, t.verb, t.title, t.text]).toEqual(["failed", "Could not undo", "", "Could not undo"]);
  expect(t.secondsLeft).toBeGreaterThan(0);
});

test("a notice's tone is the caller's: alert unless it says done", () => {
  pushNoticeToast("The move was saved.", "done");
  pushNoticeToast("Could not move the card");
  const notices = toastsView().shown.filter((t) => t.kind === "notice");
  expect(notices.map((n) => (n.kind === "notice" ? n.tone : null))).toEqual(["done", "alert"]);
});
