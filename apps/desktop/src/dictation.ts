import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { PRIVACY_SETTINGS_URLS } from "@aftermath/contracts";
import { app, type BrowserWindow, shell, systemPreferences, type WebContents } from "electron";
import {
  audioLine,
  cancelLine,
  type HelperReady,
  parseAudio,
  parseHelperLine,
  parseId,
  parseStart,
  type StartRequest,
  startLine,
  stopLine,
} from "./dictation-wire.js";
import {
  DICTATION_AUDIO_CHANNEL,
  DICTATION_CANCEL_CHANNEL,
  DICTATION_EVENT_CHANNEL,
  DICTATION_OPEN_PRIVACY_CHANNEL,
  DICTATION_PREPARE_CHANNEL,
  type DictationEvent,
  type DictationReadiness,
  DICTATION_START_CHANNEL,
  DICTATION_STOP_CHANNEL,
} from "./ipc.js";
import { installWhisperIpc, whisperModel } from "./whisper-model.js";
import { e2eHidden, isAppPage } from "./window.js";

/*
 * Dictation in the composer. The renderer captures the microphone and streams the samples here;
 * the main hands them to the on-device recogniser, the device helper's `--speech` mode
 * (Speech.swift), and sends each window the text of the dictation it started. One helper process
 * for the app's life, spawned on the first dictation (the model then stays loaded); it ends with
 * the app, when its stdin closes. Audio and text are never logged or written anywhere.
 */

const HELPER_NAME = "aftermath-device-helper";
const ASAR_SEGMENT = "/app.asar/";
/** The helper's `ready` comes within this, or it counts as failed (and is asked again next time). */
const READY_TIMEOUT_MS = 15_000;
/**
 * E2E only (unpackaged): an absolute path to an executable (or a `.mjs` script, run under this
 * Electron as Node) speaking the `--speech` protocol, standing in for the real recogniser; with it
 * the microphone is not asked for, and Chromium's fake device replaces it.
 */
const STAND_IN_ENV = "AFTERMATH_TEST_SPEECH_HELPER";

const here = path.dirname(fileURLToPath(import.meta.url));

const standIn = (): string | undefined => {
  if (app.isPackaged) return undefined;
  const value = process.env[STAND_IN_ENV];
  return value !== undefined && value !== "" ? value : undefined;
};

// With the stand-in, Chromium's fake microphone (a tone) replaces the real one and its
// permission UI: an E2E run never opens the owner's microphone. Switches must precede `ready`.
if (standIn() !== undefined) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}

/** How to run `binary`: a `.mjs`/`.js` stand-in runs under this Electron as plain Node. */
const helperCommand = (binary: string): { command: string; args: string[]; env?: NodeJS.ProcessEnv } =>
  /\.m?js$/.test(binary)
    ? { command: process.execPath, args: [binary, "--speech"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }
    : { command: binary, args: ["--speech"] };

/**
 * The helper binary, first found of: beside the `app.asar` this bundle runs from (the packaged
 * app's `Contents/Resources`, also when stock Electron runs the shipped asar), the app's
 * `resourcesPath`, and (dev only) the workspace build. The same places the server looks.
 */
export const speechHelperBinary = (): string | null => {
  const testHelper = standIn();
  if (testHelper !== undefined) return path.isAbsolute(testHelper) && existsSync(testHelper) ? testHelper : null;
  const candidates: string[] = [];
  const asarAt = `${here}/`.indexOf(ASAR_SEGMENT);
  if (asarAt >= 0) candidates.push(path.join(here.slice(0, asarAt), HELPER_NAME));
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resources === "string" && resources !== "") candidates.push(path.join(resources, HELPER_NAME));
  if (asarAt < 0) candidates.push(path.resolve(here, "../../device-helper/.build/release", HELPER_NAME));
  return candidates.find((p) => existsSync(p)) ?? null;
};

const whisper = whisperModel(speechHelperBinary, () => standIn() !== undefined);

type Ensured = HelperReady | "no-helper" | "helper-failed";

/** The one speech helper process and the dictations running through it. */
class SpeechHelper {
  private child: ChildProcess | null = null;
  private ready: Promise<Ensured> | null = null;
  /** Each running dictation's window, by dictation id. */
  private readonly owners = new Map<string, WebContents>();

  /** The helper's `ready`, spawning it first if it is not running. */
  ensure(): Promise<Ensured> {
    if (this.ready !== null) return this.ready;
    const binary = speechHelperBinary();
    if (binary === null) return Promise.resolve("no-helper");
    const ready = new Promise<Ensured>((resolve) => {
      let settled = false;
      const settle = (value: Ensured): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      let child: ChildProcess;
      try {
        // stderr is the helper's own log (never audio or text): it joins the app's.
        const { command, args, env } = helperCommand(binary);
        child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], ...(env === undefined ? {} : { env }) });
      } catch (error) {
        console.error(`[desktop] speech helper failed to start: ${error instanceof Error ? error.message : String(error)}`);
        settle("helper-failed");
        return;
      }
      this.child = child;
      const timer = setTimeout(() => {
        console.error("[desktop] speech helper gave no ready in time");
        settle("helper-failed");
        child.kill("SIGKILL");
      }, READY_TIMEOUT_MS);
      // A write after the helper died must not throw out of the main.
      child.stdin?.on("error", () => undefined);
      child.on("error", (error) => {
        console.error(`[desktop] speech helper: ${error.message}`);
        settle("helper-failed");
      });
      child.on("exit", (code, signal) => {
        console.error(`[desktop] speech helper exited (${signal ?? code})`);
        settle("helper-failed");
        // A late exit of a helper already replaced (one that timed out) touches nothing of the new one's.
        if (this.child !== child) return;
        this.child = null;
        this.ready = null;
        this.endAll();
      });
      if (child.stdout === null) return;
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
        const message = parseHelperLine(line);
        if (message === null) return;
        if (message.kind === "ready") settle(message.ready);
        else this.deliver(message.event);
      });
    });
    this.ready = ready;
    // A failed start is asked again next time, not remembered.
    void ready.then((value) => {
      if ((value === "helper-failed" || value === "no-helper") && this.ready === ready) this.ready = null;
    });
    return ready;
  }

  start(owner: WebContents, request: StartRequest): void {
    if (this.child === null) {
      this.reject(owner, request.id);
      return;
    }
    this.owners.set(request.id, owner);
    // Chosen but not downloaded (yet): Apple's recogniser runs meanwhile.
    this.write(startLine(request, request.engine === "whisper" ? whisper.readyFolder() : null));
  }

  audio(owner: WebContents, id: string, pcm: Uint8Array): void {
    if (this.owners.get(id) === owner) this.write(audioLine(id, pcm));
  }

  stop(owner: WebContents, id: string): void {
    if (this.owners.get(id) === owner) this.write(stopLine(id));
  }

  cancel(owner: WebContents, id: string): void {
    if (this.owners.get(id) === owner) this.write(cancelLine(id));
  }

  /** A window went away: its dictations are dropped. */
  release(owner: WebContents): void {
    for (const [id, o] of this.owners) {
      if (o !== owner) continue;
      this.owners.delete(id);
      this.write(cancelLine(id));
    }
  }

  private write(line: string): void {
    const stdin = this.child?.stdin;
    if (stdin === undefined || stdin === null || stdin.destroyed) return;
    stdin.write(line);
  }

  private deliver(event: DictationEvent): void {
    const owner = this.owners.get(event.id);
    if (owner === undefined) return;
    if (event.type === "done") this.owners.delete(event.id);
    if (!owner.isDestroyed()) owner.send(DICTATION_EVENT_CHANNEL, event);
  }

  /** A dictation that cannot run (no helper): its window hears an error and its end. */
  private reject(owner: WebContents, id: string): void {
    if (owner.isDestroyed()) return;
    owner.send(DICTATION_EVENT_CHANNEL, { type: "error", id, reason: "helper-exited", detail: "" } satisfies DictationEvent);
    owner.send(DICTATION_EVENT_CHANNEL, { type: "done", id, text: "", cancelled: false } satisfies DictationEvent);
  }

  /** The helper died: every running dictation ends, nothing kept. */
  private endAll(): void {
    const running = [...this.owners];
    this.owners.clear();
    for (const [id, owner] of running) this.reject(owner, id);
  }
}

const helper = new SpeechHelper();

/** The microphone, asked for the first time only; macOS remembers the answer. */
const microphoneAccess = async (): Promise<"granted" | "denied" | "restricted"> => {
  if (standIn() !== undefined) return "granted";
  const status = systemPreferences.getMediaAccessStatus("microphone");
  if (status === "granted") return "granted";
  if (status === "restricted") return "restricted";
  // A hidden E2E app never puts the system's prompt on the owner's screen.
  if (status === "not-determined" && !e2eHidden()) {
    return (await systemPreferences.askForMediaAccess("microphone")) ? "granted" : "denied";
  }
  return "denied";
};

/** `askMicrophone` false: only the recogniser (Settings lists its languages without a prompt). */
const prepare = async (askMicrophone: boolean): Promise<DictationReadiness> => {
  if (process.platform !== "darwin") return { ok: false, reason: "unsupported-os" };
  const ready = await helper.ensure();
  if (ready === "no-helper" || ready === "helper-failed") return { ok: false, reason: ready };
  if (!ready.available) return { ok: false, reason: ready.reason === "macos" ? "unsupported-os" : "engine-unavailable" };
  if (!askMicrophone) return { ok: true, locales: ready.locales, installed: ready.installed };
  const mic = await microphoneAccess();
  if (mic !== "granted") return { ok: false, reason: mic === "restricted" ? "mic-restricted" : "mic-denied" };
  // With the stand-in the page feeds synthetic silence: a sandboxed test suite never gets audio
  // capture to open (it hangs before the first chunk), and E2E needs no real sound.
  return { ok: true, locales: ready.locales, installed: ready.installed, ...(standIn() !== undefined ? { fakeMicrophone: true } : {}) };
};

/** Dictation's IPC for `win`: only its own page's main frame is heard. */
export const installDictationIpc = (win: BrowserWindow): void => {
  installWhisperIpc(win, whisper);
  const contents = win.webContents;
  const ownPage = (frame: Electron.WebFrameMain | null): boolean =>
    frame !== null && frame.parent === null && isAppPage(frame.url);
  contents.ipc.handle(DICTATION_PREPARE_CHANNEL, async (event, options: unknown): Promise<DictationReadiness> => {
    if (!ownPage(event.senderFrame)) return { ok: false, reason: "helper-failed" };
    const askMicrophone = !(typeof options === "object" && options !== null && (options as { microphone?: unknown }).microphone === false);
    return prepare(askMicrophone);
  });
  contents.ipc.handle(DICTATION_OPEN_PRIVACY_CHANNEL, async (event, kind: unknown): Promise<boolean> => {
    if (!ownPage(event.senderFrame) || (kind !== "microphone" && kind !== "speech")) return false;
    // Looked up at call time: E2E replaces it in the main process.
    await shell.openExternal(PRIVACY_SETTINGS_URLS[kind]);
    return true;
  });
  contents.ipc.on(DICTATION_START_CHANNEL, (event, payload: unknown) => {
    const request = parseStart(payload);
    if (request !== null && ownPage(event.senderFrame)) helper.start(contents, request);
  });
  contents.ipc.on(DICTATION_AUDIO_CHANNEL, (event, payload: unknown) => {
    const chunk = parseAudio(payload);
    if (chunk !== null && ownPage(event.senderFrame)) helper.audio(contents, chunk.id, chunk.pcm);
  });
  contents.ipc.on(DICTATION_STOP_CHANNEL, (event, payload: unknown) => {
    const id = parseId(payload);
    if (id !== null && ownPage(event.senderFrame)) helper.stop(contents, id);
  });
  contents.ipc.on(DICTATION_CANCEL_CHANNEL, (event, payload: unknown) => {
    const id = parseId(payload);
    if (id !== null && ownPage(event.senderFrame)) helper.cancel(contents, id);
  });
  // A reload drops the page's dictation as surely as closing the window does.
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) helper.release(contents);
  });
  contents.once("destroyed", () => helper.release(contents));
};
