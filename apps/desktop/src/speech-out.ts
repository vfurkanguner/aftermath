import { type ChildProcess, execFile, spawn } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { app, type BrowserWindow } from "electron";
import { speechHelperBinary } from "./dictation.js";
import { SPEECH_OUT_SPEAK_CHANNEL, SPEECH_OUT_STOP_CHANNEL, SPEECH_OUT_VOICES_CHANNEL, type SpeechOutResult } from "./ipc.js";
import { parseSpeak, parseVoices, type SpeakRequest, type SpeechVoice } from "./speech-out-wire.js";
import { e2eHidden, isAppPage } from "./window.js";

/*
 * Voice mode (UI v3 P8d): the agent's reply read aloud with macOS's own speech, on this Mac. The
 * device helper's `--speak` reads it in a voice of the reply's language (the owner's own where it
 * speaks it); a build without the helper falls back to `/usr/bin/say` and the system's voice.
 * One utterance per window at a time; a new one stops the last. The text goes to either on its
 * stdin, never on its command line (no length limit, nothing read as an option, nothing in `ps`).
 * Nothing is logged or kept.
 */

const SAY = "/usr/bin/say";
/**
 * E2E only (unpackaged): a file each utterance is appended to as one JSON line instead of being
 * spoken; the utterance then "lasts" `STAND_IN_MS` (a stop ends it sooner). A hidden E2E app
 * without it speaks nothing and completes at once: a test run never makes a sound.
 */
const STAND_IN_ENV = "AFTERMATH_TEST_SPEECH_OUT_LOG";
const STAND_IN_MS = 400;

const standInLog = (): string | undefined => {
  if (app.isPackaged) return undefined;
  const value = process.env[STAND_IN_ENV];
  return value !== undefined && value !== "" ? value : undefined;
};

interface Utterance {
  readonly id: string;
  /** Ends it now (`completed: false`). */
  readonly stop: () => void;
}

/** The command that reads its stdin aloud. */
const speakCommand = (voice: string): { command: string; args: string[] } => {
  const helper = speechHelperBinary();
  if (helper === null) return { command: SAY, args: ["-f", "-"] };
  return { command: helper, args: voice === "" ? ["--speak"] : ["--speak", "--voice", voice] };
};

/** The voices on this Mac; none without the helper or in a hidden E2E app. */
const listVoices = (): Promise<SpeechVoice[]> => {
  const helper = e2eHidden() || standInLog() !== undefined || process.platform !== "darwin" ? null : speechHelperBinary();
  if (helper === null) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(helper, ["--voices"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve(error === null ? parseVoices(stdout) : []);
    });
  });
};

/** Speaks `text`, resolving when it ends; `onStart` gets its stopper. */
const speakText = ({ text, voice }: SpeakRequest, onStart: (stop: () => void) => void): Promise<SpeechOutResult> => {
  const log = standInLog();
  if (log !== undefined || e2eHidden()) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (completed: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: true, completed });
      };
      const timer = setTimeout(() => finish(true), log === undefined ? 0 : STAND_IN_MS);
      onStart(() => finish(false));
      if (log !== undefined) void appendFile(log, `${JSON.stringify({ text })}\n`).catch(() => undefined);
    });
  }
  if (process.platform !== "darwin") return Promise.resolve({ ok: false, reason: "unsupported-os" });
  return new Promise((resolve) => {
    let child: ChildProcess;
    let stopped = false;
    try {
      const { command, args } = speakCommand(voice);
      child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    } catch {
      resolve({ ok: false, reason: "failed" });
      return;
    }
    onStart(() => {
      stopped = true;
      child.kill("SIGTERM");
    });
    child.once("error", () => resolve({ ok: false, reason: "failed" }));
    child.once("exit", (code) => {
      if (stopped) resolve({ ok: true, completed: false });
      else resolve(code === 0 ? { ok: true, completed: true } : { ok: false, reason: "failed" });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(text);
  });
};

/** Speech out's IPC for `win`: only its own page's main frame is heard. */
export const installSpeechOutIpc = (win: BrowserWindow): void => {
  const contents = win.webContents;
  let current: Utterance | null = null;
  const stopCurrent = (): void => {
    const u = current;
    current = null;
    u?.stop();
  };
  const ownPage = (frame: Electron.WebFrameMain | null): boolean =>
    frame !== null && frame.parent === null && isAppPage(frame.url);

  contents.ipc.handle(SPEECH_OUT_SPEAK_CHANNEL, async (event, payload: unknown): Promise<SpeechOutResult> => {
    if (!ownPage(event.senderFrame)) return { ok: false, reason: "invalid" };
    const request = parseSpeak(payload);
    if (request === null) return { ok: false, reason: "invalid" };
    stopCurrent();
    const result = await speakText(request, (stop) => {
      current = { id: request.id, stop };
    });
    if (current?.id === request.id) current = null;
    return result;
  });
  contents.ipc.handle(SPEECH_OUT_VOICES_CHANNEL, async (event): Promise<SpeechVoice[]> => (ownPage(event.senderFrame) ? listVoices() : []));
  contents.ipc.on(SPEECH_OUT_STOP_CHANNEL, (event) => {
    if (ownPage(event.senderFrame)) stopCurrent();
  });
  // A reload or a closed window says nothing more.
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) stopCurrent();
  });
  contents.once("destroyed", stopCurrent);
};
