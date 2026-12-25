import { ChunkBuffer, levelOf, resample, TARGET_RATE, toInt16 } from "./pcm";

/*
 * The microphone, for one dictation: opened when it starts, closed (the system's mic indicator
 * goes off) as soon as it stops. Samples go to `onChunk` as 16 kHz Int16 PCM and are kept nowhere.
 */

export interface Recorder {
  /**
   * The speaker is done: keeps listening a moment longer (a key is let go right on the last
   * word), hands on everything still buffered, then closes the microphone. Resolves when the
   * last chunk has gone to `onChunk`.
   */
  finish(): Promise<void>;
  /** Closes the microphone now; what is still buffered is dropped (a cancel, an error). */
  close(): void;
}

/** How long the microphone stays open after the stop, for the last syllable. */
const TAIL_MS = 150;
/** A flush the worklet does not answer within this is given up on. */
const FLUSH_TIMEOUT_MS = 300;
/**
 * A suspended context's `resume()` can stay pending (no user activation left after a slow first
 * start): the recorder is handed back after this anyway, so a stop never waits on it.
 */
const RESUME_TIMEOUT_MS = 1_000;
const TAP_NAME = "aftermath-dictation-tap";
/**
 * `public/dictation-tap.worklet.js`, beside index.html (the dev server's root, the build's dist/):
 * the app's own origin, as the CSP's `script-src 'self'` requires. Resolved when first used.
 */
const TAP_FILE = "dictation-tap.worklet.js";

export class MicrophoneError extends Error {
  constructor(readonly kind: "denied" | "missing" | "failed", message: string) {
    super(message);
  }
}

/** A synthetic chunk's length: 100 ms at 16 kHz. */
const FAKE_CHUNK_SAMPLES = TARGET_RATE / 10;

/**
 * E2E only (the desktop's speech stand-in, `fakeMicrophone`): silence in 100 ms chunks at level
 * 0, opening no device and no audio context. A sandboxed suite can't open audio capture at all.
 */
export const startFakeRecorder = (onChunk: (pcm: Uint8Array) => void, onLevel: (level: number) => void): Recorder => {
  const silence = new Uint8Array(FAKE_CHUNK_SAMPLES * 2);
  const timer = setInterval(() => {
    onLevel(0);
    onChunk(silence);
  }, 100);
  const close = (): void => clearInterval(timer);
  return {
    finish: async () => {
      await new Promise((resolve) => setTimeout(resolve, TAIL_MS));
      close();
    },
    close,
  };
};

/** The microphones this Mac has now, by name (none are named before the first permission). */
export const microphones = async (): Promise<readonly { readonly id: string; readonly label: string }[]> => {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === "audioinput" && d.label !== "" && d.deviceId !== "default" && d.deviceId !== "communications")
      .map((d) => ({ id: d.deviceId, label: d.label }));
  } catch {
    return [];
  }
};

/** `microphone`: the chosen one's name ("" is the system's); one that is unplugged falls back to the system's. */
export const startRecorder = async (
  onChunk: (pcm: Uint8Array) => void,
  onLevel: (level: number) => void,
  microphone = "",
): Promise<Recorder> => {
  let stream: MediaStream;
  try {
    const chosen = microphone === "" ? undefined : (await microphones()).find((m) => m.label === microphone);
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...(chosen === undefined ? {} : { deviceId: { ideal: chosen.id } }), channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") throw new MicrophoneError("denied", name);
    if (name === "NotFoundError" || name === "OverconstrainedError") throw new MicrophoneError("missing", name);
    throw new MicrophoneError("failed", error instanceof Error ? error.message : String(error));
  }
  const context = new AudioContext({ sampleRate: TARGET_RATE });
  let closed = false;
  let onFlushed: (() => void) | null = null;
  const chunks = new ChunkBuffer(onChunk);
  const close = (): void => {
    if (closed) return;
    closed = true;
    onFlushed?.();
    onFlushed = null;
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => undefined);
  };
  let tap: AudioWorkletNode;
  try {
    await context.audioWorklet.addModule(new URL(TAP_FILE, document.baseURI).href);
    const source = context.createMediaStreamSource(stream);
    tap = new AudioWorkletNode(context, TAP_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    // Pulled through a muted gain so the graph runs; nothing is played back.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(tap);
    tap.connect(mute);
    mute.connect(context.destination);
    tap.port.onmessage = (e: MessageEvent<Float32Array | { type: string }>) => {
      if (closed) return;
      if (!(e.data instanceof Float32Array)) {
        if (e.data.type === "flushed") onFlushed?.();
        return;
      }
      const samples = resample(e.data, context.sampleRate, TARGET_RATE);
      onLevel(levelOf(samples));
      chunks.push(toInt16(samples));
    };
    if (context.state === "suspended") {
      await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, RESUME_TIMEOUT_MS))]);
    }
  } catch (error) {
    close();
    throw new MicrophoneError("failed", error instanceof Error ? error.message : String(error));
  }
  let finishing: Promise<void> | null = null;
  return {
    finish: () => {
      if (finishing !== null) return finishing;
      finishing = (async () => {
        if (closed) return;
        await new Promise((resolve) => setTimeout(resolve, TAIL_MS));
        if (closed) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
          onFlushed = () => {
            clearTimeout(timer);
            resolve();
          };
          tap.port.postMessage({ type: "flush" });
        });
        if (closed) return;
        chunks.flush();
        close();
      })();
      return finishing;
    },
    close,
  };
};
