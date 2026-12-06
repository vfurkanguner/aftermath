import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

/*
 * A dictation's sending, end to end inside `dictation.ts`: a fake recogniser (the desktop bridge)
 * and microphone, fake time. What reaches the composer (`sink`) and whether it is sent.
 */

vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false }));
let onLevel: ((level: number) => void) | null = null;
vi.mock("./recorder", () => ({
  MicrophoneError: class extends Error {},
  startRecorder: async (_pcm: unknown, level: (l: number) => void) => {
    onLevel = level;
    return { finish: () => Promise.resolve(), close: () => undefined };
  },
}));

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
  setDictationPrefs({ autoSendMs: 3_500, sendPhrase: true });
});
afterEach(() => {
  dictation.cancelDictation();
  vi.useRealTimers();
});

describe("a send phrase at the end", () => {
  test("is stripped; the rest goes in and is sent", async () => {
    await start();
    say("Devam et gönder");
    expect(dictation.getDictationView().willSend).toBe(true);
    finalText = "Devam et, gönder.";
    dictation.stopDictation();
    expect(dictation.getDictationView().sending).toBe(true);
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et", true);
  });

  test("alone, sends what the composer already holds", async () => {
    await start();
    say("Gönder.");
    finalText = "Gönder.";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "", true);
  });

  test("in the middle is ordinary text", async () => {
    await start();
    say("I'll send it tomorrow");
    expect(dictation.getDictationView().willSend).toBe(false);
    finalText = "I'll send it tomorrow.";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "I'll send it tomorrow.", false);
  });

  test("once settled, a short quiet stops and sends without a key", async () => {
    await start();
    say("Testleri yaz", "gönder");
    await settle(2_000);
    // Still live (volatile): nothing yet.
    expect(bridge.stop).not.toHaveBeenCalled();
    say("Testleri yaz gönder");
    finalText = "Testleri yaz gönder";
    await settle(1_300);
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Testleri yaz", true);
  });

  test("voice after a settled phrase waits: the speaker went on", async () => {
    await start();
    say("I want to send");
    // Still talking for 2 s, the recogniser not yet showing it.
    for (let t = 0; t < 2_000; t += 50) {
      onLevel?.(0.8);
      await settle(50);
    }
    expect(bridge.stop).not.toHaveBeenCalled();
    say("I want to send the logs");
    expect(dictation.getDictationView().willSend).toBe(false);
    await settle(1_300);
    expect(bridge.stop).not.toHaveBeenCalled();
  });

  test("a held key: sent on release, not before", async () => {
    await start("hold");
    say("Devam et gönder");
    await settle(5_000);
    expect(bridge.stop).not.toHaveBeenCalled();
    finalText = "Devam et gönder";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et", true);
  });

  test("off in Settings: the phrase is text and nothing is sent", async () => {
    setDictationPrefs({ sendPhrase: false, autoSendMs: null });
    await start();
    say("Devam et gönder");
    expect(dictation.getDictationView().willSend).toBe(false);
    finalText = "Devam et gönder";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et gönder", false);
  });

  test("Esc while it shows Will send: no send; the dictation goes on and only inserts", async () => {
    await start();
    say("Devam et gönder");
    dictation.escapeDictation();
    expect(dictation.getDictationView()).toMatchObject({ phase: "listening", willSend: false });
    await settle(10_000);
    expect(bridge.stop).not.toHaveBeenCalled();
    finalText = "Devam et gönder";
    dictation.stopDictation();
    await settle();
    expect(sink).toHaveBeenCalledExactlyOnceWith("p1", "Devam et gönder", false);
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

  test("an empty final text is never auto-sent", async () => {
    await start();
    say("hmm");
    finalText = "";
    // The recogniser took it back: the final text is empty, and the live text too.
    bridge.stop.mockImplementationOnce((id: string) => {
      say("");
      emit?.({ type: "done", id, text: "", cancelled: false });
    });
    await settle(3_600);
    expect(sink).not.toHaveBeenCalled();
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
