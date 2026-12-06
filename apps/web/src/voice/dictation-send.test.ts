import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

/*
 * A dictation's sending, end to end inside `dictation.ts`: a fake recogniser (the desktop bridge)
 * and microphone, fake time. What reaches the composer (`sink`) and whether it is sent.
 */

vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false }));
let onLevel: ((level: number) => void) | null = null;
/** When set, the microphone is still opening: `startRecorder` waits on this. */
let micOpening: Promise<void> | null = null;
const micClosed = vi.fn();
vi.mock("./recorder", () => ({
  MicrophoneError: class extends Error {},
  startRecorder: async (_pcm: unknown, level: (l: number) => void) => {
    onLevel = level;
    if (micOpening !== null) await micOpening;
    return { finish: () => Promise.resolve(), close: micClosed };
  },
  startFakeRecorder: (_pcm: unknown, level: (l: number) => void) => {
    fakeMicUsed = true;
    onLevel = level;
    return { finish: () => Promise.resolve(), close: micClosed };
  },
}));
let fakeMicUsed = false;

type Event =
  | { type: "text"; id: string; final: string; volatile: string }
  | { type: "done"; id: string; text: string; cancelled: boolean };
let emit: ((e: Event) => void) | null = null;
let currentId = "";
/** What the recogniser's final text will be when it is stopped. */
let finalText = "";
const bridge = {
  prepare: vi.fn(async () => ({ ok: true as const })),
  start: vi.fn((id: string) => {
    currentId = id;
  }),
  audio: vi.fn(),
  stop: vi.fn((id: string) => emit?.({ type: "done", id, text: finalText, cancelled: false })),
  cancel: vi.fn(),
  onEvent: (cb: (e: Event) => void) => {
    emit = cb;
    return () => undefined;
  },
};
const storage = new Map<string, string>();
vi.stubGlobal("window", {
  aftermathShell: { dictation: bridge },
  addEventListener: () => undefined,
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  },
});

const dictation = await import("./dictation");
const { setDictationPrefs } = await import("./dictation-prefs");
const sink = vi.fn((_panelId: string, _text: string, _submit: boolean) => undefined);
dictation.setDictationSink(sink);

const say = (final: string, volatile = ""): void => emit?.({ type: "text", id: currentId, final, volatile });
/** Lets the stop's promise chain (microphone tail, then the recogniser's stop) run. */
const settle = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const start = async (mode: "hold" | "toggle" = "toggle"): Promise<void> => {
  await dictation.startDictation("p1", mode);
  expect(dictation.getDictationView().phase).toBe("listening");
};

beforeEach(() => {
  vi.useFakeTimers();
  sink.mockClear();
  bridge.stop.mockClear();
  micOpening = null;
  micClosed.mockClear();
  setDictationPrefs({ autoSendMs: 3_500 });
});
afterEach(() => {
  dictation.cancelDictation();
  vi.useRealTimers();
});

describe("Insert (■, the dictation key, the Insert button)", () => {
  test("inserts, unsent", async () => {
    await start();
    say("Devam et gönder");
    finalText = "Devam et gönder";
    dictation.stopDictation();
    await settle();
    // A send word in the text is just text: nothing is stripped, nothing is sent.
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et gönder", false);
  });

  test("■ stops the running dictation even from a copy of the button with another panel id", async () => {
    await start();
    say("devam et");
    finalText = "Devam et.";
    dictation.toggleDictation("p2");
    expect(dictation.getDictationView().phase).toBe("finishing");
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et.", false);
  });

  test("works while the microphone is still opening: the recogniser already listens", async () => {
    let open: () => void = () => undefined;
    micOpening = new Promise<void>((resolve) => {
      open = resolve;
    });
    void dictation.startDictation("p1", "toggle");
    await settle();
    // The recogniser started and is showing text; the microphone promise hasn't resolved.
    expect(bridge.start).toHaveBeenCalled();
    say("Devam et");
    finalText = "";
    dictation.stopDictation();
    expect(dictation.getDictationView().phase).toBe("finishing");
    await settle();
    expect(bridge.stop).toHaveBeenCalledOnce();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et", false);
    // The microphone opening late is closed at once.
    open();
    await settle();
    expect(micClosed).toHaveBeenCalled();
  });

  test("before the recogniser starts, a stop just ends it", async () => {
    let ready: (v: { ok: true }) => void = () => undefined;
    bridge.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    void dictation.startDictation("p1", "toggle");
    dictation.stopDictation();
    ready({ ok: true });
    await settle();
    expect(dictation.getDictationView().phase).toBe("idle");
    expect(sink).not.toHaveBeenCalled();
  });
});

describe("auto-send after silence", () => {
  test("never before any speech", async () => {
    await start();
    for (let t = 0; t < 10_000; t += 100) {
      onLevel?.(0.01);
      await settle(100);
    }
    expect(bridge.stop).not.toHaveBeenCalled();
    expect(dictation.getDictationView().countdown).toBeNull();
  });

  test("after speech and 3.5 s of quiet: a countdown, then it is inserted and sent", async () => {
    await start();
    say("devam et");
    await settle(1_000);
    expect(dictation.getDictationView().countdown).toBeNull();
    await settle(1_200);
    expect(dictation.getDictationView().countdown?.remainingMs).toBeGreaterThan(0);
    expect(bridge.stop).not.toHaveBeenCalled();
    finalText = "Devam et.";
    await settle(1_500);
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et.", true);
  });

  test("new text starts the silence over", async () => {
    await start();
    say("devam");
    await settle(3_000);
    say("devam et");
    await settle(3_000);
    expect(bridge.stop).not.toHaveBeenCalled();
    finalText = "devam et";
    await settle(700);
    expect(sink).toHaveBeenCalledWith("p1", "devam et", true);
  });

  test("Esc during the countdown keeps listening and keeps the text unsent", async () => {
    await start();
    say("devam et");
    await settle(2_500);
    expect(dictation.getDictationView().countdown).not.toBeNull();
    dictation.escapeDictation();
    expect(dictation.getDictationView()).toMatchObject({ phase: "listening", countdown: null });
    await settle(10_000);
    expect(bridge.stop).not.toHaveBeenCalled();
    finalText = "devam et";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "devam et", false);
  });

  test("the insert key or ■ during the countdown inserts without sending", async () => {
    await start();
    say("devam et");
    await settle(2_500);
    finalText = "devam et";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "devam et", false);
  });

  test("Esc a moment late (the send is finishing) still inserts, unsent", async () => {
    await start();
    say("devam et");
    // The recogniser is slow to finish: Esc lands while it does.
    bridge.stop.mockImplementationOnce(() => undefined);
    await settle(3_600);
    expect(dictation.getDictationView()).toMatchObject({ phase: "finishing", sending: true });
    dictation.escapeDictation();
    expect(dictation.getDictationView()).toMatchObject({ phase: "finishing", sending: false });
    emit?.({ type: "done", id: currentId, text: "Devam et.", cancelled: false });
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et.", false);
  });

  test("a held key never auto-sends", async () => {
    await start("hold");
    say("devam et");
    await settle(10_000);
    expect(bridge.stop).not.toHaveBeenCalled();
  });

  test("Off never auto-sends", async () => {
    setDictationPrefs({ autoSendMs: null });
    await start();
    say("devam et");
    await settle(10_000);
    expect(bridge.stop).not.toHaveBeenCalled();
  });

  test("an empty final after the silence still sends what the panel showed (legacy engine)", async () => {
    await start();
    say("Merhaba", "nasılsın");
    // The legacy recogniser ends a request that heard seconds of silence with an empty final: a
    // blank text event, then done with "". The owner saw the words: they go in and are sent.
    bridge.stop.mockImplementationOnce((id: string) => {
      say("");
      emit?.({ type: "done", id, text: "", cancelled: false });
    });
    await settle(3_600);
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Merhaba nasılsın", true);
    expect(dictation.getDictationView()).toMatchObject({ phase: "idle", error: null });
  });

  test("the blank text while finishing doesn't wipe the panel", async () => {
    await start();
    say("Merhaba");
    bridge.stop.mockImplementationOnce(() => say(""));
    await settle(3_600);
    expect(dictation.getDictationView()).toMatchObject({ phase: "finishing", settled: "Merhaba" });
  });

  test("the recogniser late with nothing: the fallback sends what the panel showed", async () => {
    await start();
    say("Merhaba");
    bridge.stop.mockImplementationOnce(() => say(""));
    await settle(3_600 + 8_000);
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Merhaba", true);
  });

  test("■ with an empty final inserts what the panel showed, unsent", async () => {
    await start();
    say("devam et");
    finalText = "";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "devam et", false);
  });
});

describe("the speech stand-in's synthetic microphone (E2E)", () => {
  test("is used when the desktop says so, and dictation works through it", async () => {
    fakeMicUsed = false;
    bridge.prepare.mockImplementationOnce(async () => ({ ok: true as const, fakeMicrophone: true }));
    await start();
    expect(fakeMicUsed).toBe(true);
    say("devam et");
    finalText = "devam et";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "devam et", false);
  });

  test("is not used otherwise", async () => {
    fakeMicUsed = false;
    await start();
    expect(fakeMicUsed).toBe(false);
  });
});

describe("Enter / Send while listening", () => {
  test("stops, inserts and sends", async () => {
    await start("hold");
    say("refactor the parser");
    finalText = "Refactor the parser.";
    dictation.stopDictation({ send: true });
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Refactor the parser.", true);
  });
});
