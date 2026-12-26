import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, type BrowserWindow, net, type WebContents } from "electron";
import {
  WHISPER_CANCEL_CHANNEL,
  WHISPER_DOWNLOAD_CHANNEL,
  WHISPER_EVENT_CHANNEL,
  WHISPER_REMOVE_CHANNEL,
  WHISPER_STATUS_CHANNEL,
  type WhisperStatus,
} from "./ipc.js";
import { DownloadError, downloadModel } from "./whisper-download.js";
import { MODEL_FILES, MODEL_ID } from "./whisper-files.js";
import { isAppPage } from "./window.js";

/*
 * The Whisper model on this Mac (Settings › Dictation): downloaded only when the owner asks, checked
 * file by file (`whisper-download.ts`), then loaded once by the helper (`--whisper-warm`) so macOS
 * compiles it now and not during the first dictation. `READY` is written after that: without it the
 * folder is an unfinished download, which the next one continues. One model for every window.
 */

const READY = "ready";
const TOTAL = MODEL_FILES.reduce((sum, f) => sum + f.size, 0);
/** Progress goes out at most this often. */
const PROGRESS_MS = 250;
/** Compiling the model takes a minute or two; far past that it hangs. */
const WARM_TIMEOUT_MS = 15 * 60_000;

const root = (): string => path.join(app.getPath("userData"), "speech-models");
const folder = (): string => path.join(root(), MODEL_ID);

class WhisperModel {
  private status: WhisperStatus | null = null;
  private stop: AbortController | null = null;
  /** The running download, so a remove waits for it to let go of the files. */
  private work: Promise<void> | null = null;
  private readonly windows = new Set<WebContents>();
  /** E2E with the speech stand-in: the model is pretended, nothing is downloaded or run. */
  private pretendReady = false;

  constructor(
    private readonly helper: () => string | null,
    private readonly pretend: () => boolean,
  ) {}

  current(): WhisperStatus {
    this.status ??= this.onDisk() ? { state: "ready", size: TOTAL } : { state: "absent", size: TOTAL };
    return this.status;
  }

  /** The model's folder for the helper, once it can be used. */
  readyFolder(): string | null {
    return this.current().state === "ready" ? folder() : null;
  }

  watch(contents: WebContents): void {
    this.windows.add(contents);
    contents.once("destroyed", () => this.windows.delete(contents));
  }

  download(): void {
    if (this.work !== null || this.current().state === "ready") return;
    const stop = new AbortController();
    this.stop = stop;
    this.set({ state: "downloading", size: TOTAL, received: 0 });
    this.work = this.run(stop.signal).finally(() => {
      this.work = null;
      this.stop = null;
    });
  }

  /** Stops the download; what is there stays for the next one. */
  cancel(): void {
    this.stop?.abort();
  }

  async remove(): Promise<void> {
    this.cancel();
    await this.work;
    this.pretendReady = false;
    // Every version's folder: they are this file's alone.
    await rm(root(), { recursive: true, force: true });
    this.set({ state: "absent", size: TOTAL });
  }

  private onDisk(): boolean {
    return this.pretend() ? this.pretendReady : existsSync(path.join(folder(), READY));
  }

  private async run(signal: AbortSignal): Promise<void> {
    try {
      if (this.pretend()) {
        this.pretendReady = true;
      } else {
        let sent = 0;
        await downloadModel(folder(), MODEL_FILES, {
          // Electron's own network: the system's proxy counts.
          fetcher: ((url: string, init?: RequestInit) => net.fetch(url, init)) as typeof fetch,
          signal,
          onProgress: (received) => {
            const now = Date.now();
            if (now - sent < PROGRESS_MS) return;
            sent = now;
            this.set({ state: "downloading", size: TOTAL, received });
          },
        });
        this.set({ state: "preparing", size: TOTAL });
        await this.warm(signal);
        await writeFile(path.join(folder(), READY), "");
      }
      this.set({ state: "ready", size: TOTAL });
    } catch (error) {
      if (signal.aborted) {
        this.set({ state: "absent", size: TOTAL });
        return;
      }
      console.error(`[desktop] whisper model: ${error instanceof Error ? error.message : String(error)}`);
      this.set({ state: "absent", size: TOTAL, error: error instanceof DownloadError ? error.reason : "prepare" });
    }
  }

  private warm(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const helper = this.helper();
      if (helper === null) {
        reject(new Error("no helper to load it"));
        return;
      }
      const child: ChildProcess = spawn(helper, ["--whisper-warm", folder()], {
        stdio: ["ignore", "ignore", "inherit"],
        signal,
        timeout: WARM_TIMEOUT_MS,
      });
      child.once("error", reject);
      child.once("exit", (code, killed) => {
        if (code === 0) resolve();
        else reject(new Error(`the helper couldn't load it (${killed ?? code})`));
      });
    });
  }

  private set(status: WhisperStatus): void {
    this.status = status;
    for (const contents of this.windows) if (!contents.isDestroyed()) contents.send(WHISPER_EVENT_CHANNEL, status);
  }
}

let shared: WhisperModel | null = null;
/** The app's one model; `dictation.ts` hands in where the helper is (no import cycle). */
export const whisperModel = (helper: () => string | null, pretend: () => boolean): WhisperModel => {
  shared ??= new WhisperModel(helper, pretend);
  return shared;
};
export type { WhisperModel };

/** The model's IPC for `win`: only its own page's main frame is heard. */
export const installWhisperIpc = (win: BrowserWindow, model: WhisperModel): void => {
  const contents = win.webContents;
  const ownPage = (frame: Electron.WebFrameMain | null): boolean =>
    frame !== null && frame.parent === null && isAppPage(frame.url);
  model.watch(contents);
  contents.ipc.handle(WHISPER_STATUS_CHANNEL, (event): WhisperStatus | null => (ownPage(event.senderFrame) ? model.current() : null));
  contents.ipc.on(WHISPER_DOWNLOAD_CHANNEL, (event) => {
    if (ownPage(event.senderFrame)) model.download();
  });
  contents.ipc.on(WHISPER_CANCEL_CHANNEL, (event) => {
    if (ownPage(event.senderFrame)) model.cancel();
  });
  contents.ipc.on(WHISPER_REMOVE_CHANNEL, (event) => {
    if (ownPage(event.senderFrame)) void model.remove().catch((error: unknown) => console.error(`[desktop] whisper model: ${String(error)}`));
  });
};
