import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

const respond = vi.fn(async (_threadId: string, _requestId: string, _decision: string) => undefined);
const activateSiblingTab = vi.fn((_step: 1 | -1) => true);
const insertDictated = vi.fn((_panelId: string, _text: string) => undefined);
vi.mock("@/data/store", () => ({ respond }));
vi.mock("@/dock/dock-store", () => ({ activateSiblingTab }));
/** The dictation view the runner watches: whether the command key is listening. */
let listening = false;
const viewListeners = new Set<() => void>();
const setListening = (on: boolean) => {
  listening = on;
  for (const l of viewListeners) l();
};
vi.mock("./dictation", () => ({
  insertDictated,
  setCommandHandler: () => undefined,
  getDictationView: () => ({ purpose: "command", phase: listening ? "listening" : "idle" }),
  subscribeDictation: (l: () => void) => {
    viewListeners.add(l);
    return () => viewListeners.delete(l);
  },
}));

const { getVoiceToast, runVoiceCommand, undoVoiceToast, confirmVoiceToast, dismissVoiceToast, UNDO_WINDOW_MS } = await import(
  "./command-runner"
);
const { registerPanelVoice, setDockRunner, setPendingApprovals } = await import("./voice-targets");
type Actions = import("./voice-targets").PanelVoiceActions;

const panel = (over: Partial<Actions> = {}) => {
  const actions: Actions = {
    threadId: "t1",
    running: false,
    canSend: true,
    hasText: true,
    text: "hello",
    send: vi.fn(),
    stop: vi.fn(),
    clear: vi.fn(() => vi.fn()),
    ...over,
  };
  return actions;
};

let unregister: (() => void) | null = null;
const mount = (actions: Actions): Actions => {
  unregister?.();
  unregister = registerPanelVoice("p1", () => actions);
  return actions;
};

beforeEach(() => {
  vi.useFakeTimers();
  respond.mockClear();
  insertDictated.mockClear();
  activateSiblingTab.mockClear();
  dismissVoiceToast();
});
afterEach(() => {
  setListening(false);
  unregister?.();
  unregister = null;
  setPendingApprovals("t1", []);
  setDockRunner(null);
  vi.useRealTimers();
});

describe("send, stop, approve: wait for an Undo, then run", () => {
  test("send runs after the undo window, not before", () => {
    const actions = mount(panel());
    runVoiceCommand("Gönder", "p1");
    expect(getVoiceToast()?.kind).toBe("pending");
    vi.advanceTimersByTime(UNDO_WINDOW_MS - 1);
    expect(actions.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Sent." });
  });

  test("Undo means it never runs", () => {
    const actions = mount(panel());
    runVoiceCommand("send", "p1");
    undoVoiceToast();
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Cancelled." });
    vi.advanceTimersByTime(UNDO_WINDOW_MS * 2);
    expect(actions.send).not.toHaveBeenCalled();
  });

  test("saying cancel during the window cancels it", () => {
    const actions = mount(panel({ running: true }));
    runVoiceCommand("stop", "p1");
    runVoiceCommand("vazgeç", "p1");
    vi.advanceTimersByTime(UNDO_WINDOW_MS * 2);
    expect(actions.stop).not.toHaveBeenCalled();
  });

  test("nothing to send / nothing running: a note, nothing scheduled", () => {
    const actions = mount(panel({ canSend: false, running: false }));
    runVoiceCommand("send", "p1");
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Nothing to send." });
    runVoiceCommand("stop", "p1");
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Nothing is running." });
    vi.advanceTimersByTime(UNDO_WINDOW_MS * 2);
    expect(actions.send).not.toHaveBeenCalled();
    expect(actions.stop).not.toHaveBeenCalled();
  });

  test("approve answers the oldest waiting request", () => {
    mount(panel());
    setPendingApprovals("t1", ["r1", "r2"]);
    runVoiceCommand("onayla", "p1");
    expect(getVoiceToast()?.text).toContain("oldest of 2");
    vi.advanceTimersByTime(UNDO_WINDOW_MS);
    expect(respond).toHaveBeenCalledWith("t1", "r1", "approve");
  });

  test("“yes” during the window runs it now", () => {
    const actions = mount(panel());
    runVoiceCommand("send", "p1");
    runVoiceCommand("evet", "p1");
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Sent." });
  });

  test("moving around during the window works and leaves the waiting one alone", () => {
    const run = vi.fn();
    setDockRunner(run);
    const actions = mount(panel());
    runVoiceCommand("send", "p1");
    runVoiceCommand("open the board", "p1");
    expect(run).toHaveBeenCalledWith("board");
    expect(actions.send).not.toHaveBeenCalled();
    expect(getVoiceToast()?.kind).toBe("pending");
    vi.advanceTimersByTime(UNDO_WINDOW_MS);
    expect(actions.send).toHaveBeenCalledTimes(1);
  });

  test("what is no command during the window neither runs nor drops it, nor goes in as text", () => {
    const actions = mount(panel());
    runVoiceCommand("send", "p1");
    runVoiceCommand("hmm hold that thought for now please", "p1");
    expect(actions.send).not.toHaveBeenCalled();
    expect(insertDictated).not.toHaveBeenCalled();
    expect(getVoiceToast()).toMatchObject({ kind: "pending" });
    expect((getVoiceToast() as { aside?: string }).aside).toContain("Didn't catch that");
  });

  test("another thread command during the window is asked to wait", () => {
    const actions = mount(panel());
    setPendingApprovals("t1", ["r1"]);
    runVoiceCommand("send", "p1");
    runVoiceCommand("approve", "p1");
    expect(actions.send).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect((getVoiceToast() as { aside?: string }).aside).toContain("first");
  });

  test("“stop”, “undo” and “bekle” during the window drop it", () => {
    for (const word of ["stop", "undo", "bekle"]) {
      const actions = mount(panel());
      runVoiceCommand("send", "p1");
      runVoiceCommand(word, "p1");
      vi.advanceTimersByTime(UNDO_WINDOW_MS * 2);
      expect(actions.send, word).not.toHaveBeenCalled();
    }
  });

  test("the clock waits while the command key listens, then restarts in full", () => {
    const actions = mount(panel());
    runVoiceCommand("send", "p1");
    vi.advanceTimersByTime(UNDO_WINDOW_MS - 500);
    setListening(true);
    expect(getVoiceToast()).toMatchObject({ kind: "pending", paused: true });
    vi.advanceTimersByTime(UNDO_WINDOW_MS * 3);
    expect(actions.send).not.toHaveBeenCalled();
    // A spoken "cancel" arrives in time.
    runVoiceCommand("cancel", "p1");
    setListening(false);
    vi.advanceTimersByTime(UNDO_WINDOW_MS * 2);
    expect(actions.send).not.toHaveBeenCalled();
  });

  test("a message changed in the window is not sent", () => {
    const actions = panel();
    mount(actions);
    runVoiceCommand("send", "p1");
    mount({ ...actions, text: "hello, and more typed since" });
    vi.advanceTimersByTime(UNDO_WINDOW_MS);
    expect(actions.send).not.toHaveBeenCalled();
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "The message changed; not sent." });
  });

  test("a request answered by hand in the window is left alone", () => {
    mount(panel());
    setPendingApprovals("t1", ["r1"]);
    runVoiceCommand("approve", "p1");
    setPendingApprovals("t1", []);
    vi.advanceTimersByTime(UNDO_WINDOW_MS);
    expect(respond).not.toHaveBeenCalled();
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "That request was already answered." });
  });

  test("approve with nothing waiting is a note", () => {
    mount(panel());
    runVoiceCommand("approve", "p1");
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "No request is waiting." });
  });
});

describe("deny asks first", () => {
  test("runs only once confirmed (spoken)", () => {
    mount(panel());
    setPendingApprovals("t1", ["r1"]);
    runVoiceCommand("reddet", "p1");
    expect(getVoiceToast()?.kind).toBe("confirm");
    vi.advanceTimersByTime(10_000);
    expect(respond).not.toHaveBeenCalled();
    runVoiceCommand("evet", "p1");
    expect(respond).toHaveBeenCalledWith("t1", "r1", "deny");
  });

  test("an unanswered confirmation ends saying nothing was done", () => {
    mount(panel());
    setPendingApprovals("t1", ["r1"]);
    runVoiceCommand("deny", "p1");
    vi.advanceTimersByTime(16_000);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "No answer, so nothing was done." });
    confirmVoiceToast();
    expect(respond).not.toHaveBeenCalled();
  });

  test("another command does not silently drop a waiting confirmation", () => {
    const run = vi.fn();
    setDockRunner(run);
    mount(panel());
    setPendingApprovals("t1", ["r1"]);
    runVoiceCommand("deny", "p1");
    runVoiceCommand("open the board", "p1");
    expect(getVoiceToast()?.kind).toBe("confirm");
    runVoiceCommand("evet", "p1");
    expect(respond).toHaveBeenCalledWith("t1", "r1", "deny");
  });
});

describe("clear runs at once, Undo puts the text back", () => {
  test("undo restores", () => {
    const restore = vi.fn();
    const actions = mount(panel({ clear: vi.fn(() => restore) }));
    runVoiceCommand("temizle", "p1");
    expect(actions.clear).toHaveBeenCalledTimes(1);
    expect(getVoiceToast()?.kind).toBe("undoable");
    undoVoiceToast();
    expect(restore).toHaveBeenCalledTimes(1);
  });
});

describe("cancel, yes and failures around a toast", () => {
  test("“cancel” after a clear takes it back; “yes” leaves its Undo up", () => {
    const restore = vi.fn();
    mount(panel({ clear: vi.fn(() => restore) }));
    runVoiceCommand("clear", "p1");
    runVoiceCommand("yes", "p1");
    expect(getVoiceToast()?.kind).toBe("undoable");
    runVoiceCommand("cancel", "p1");
    expect(restore).toHaveBeenCalledTimes(1);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Undone." });
  });

  test("an action that throws is said, not left stuck", () => {
    mount(
      panel({
        send: () => {
          throw new Error("boom");
        },
      }),
    );
    runVoiceCommand("send", "p1");
    vi.advanceTimersByTime(UNDO_WINDOW_MS);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "That didn't work." });
  });
});

describe("moving around runs at once", () => {
  test("dock commands go to the dock runner as their keys", () => {
    const run = vi.fn();
    setDockRunner(run);
    runVoiceCommand("open the board", null);
    runVoiceCommand("yeni sohbet", null);
    runVoiceCommand("ayarlar", null);
    expect(run.mock.calls.map((c) => c[0])).toEqual(["board", "new-tab", "settings"]);
  });

  test("next and previous tab", () => {
    runVoiceCommand("next tab", null);
    runVoiceCommand("önceki sekme", null);
    expect(activateSiblingTab.mock.calls.map((c) => c[0])).toEqual([1, -1]);
  });
});

describe("no command: never a guess", () => {
  test("goes into the composer as text, said so", () => {
    mount(panel());
    runVoiceCommand("refactor the parser", "p1");
    expect(insertDictated).toHaveBeenCalledWith("p1", "refactor the parser");
    expect(getVoiceToast()?.text).toContain("Not a command");
  });

  test("with no composer, only a note", () => {
    runVoiceCommand("refactor the parser", null);
    expect(insertDictated).not.toHaveBeenCalled();
    expect(getVoiceToast()?.text).toContain("Not a command");
  });

  test("a thread command with no thread is a note", () => {
    runVoiceCommand("send", null);
    expect(getVoiceToast()).toMatchObject({ kind: "note", text: "Open a thread first." });
  });
});
