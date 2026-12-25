import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { ModelFile } from "./whisper-files.js";

/*
 * Downloads the Whisper model's files into its folder, each checked against its SHA-256 before it
 * gets its name. Files already there and right are kept, so a stopped download goes on where it was.
 * No Electron here: unit-tested against a local server (`whisper-download.test.ts`).
 */

export type DownloadFailure = "network" | "disk" | "check";

export class DownloadError extends Error {
  constructor(
    readonly reason: DownloadFailure,
    message: string,
  ) {
    super(message);
  }
}

/** Nothing received for this long: the connection is dead. */
const STALL_MS = 60_000;

const fileHash = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

const isComplete = async (target: string, file: ModelFile): Promise<boolean> => {
  const size = await stat(target).then(
    (s) => s.size,
    () => -1,
  );
  return size === file.size && (await fileHash(target)) === file.sha256;
};

const downloadFile = async (
  target: string,
  file: ModelFile,
  fetcher: typeof fetch,
  signal: AbortSignal,
  received: (bytes: number) => void,
): Promise<void> => {
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), STALL_MS);
  const part = `${target}.part`;
  try {
    const response = await fetcher(file.url, { signal: AbortSignal.any([signal, stalled.signal]) });
    if (!response.ok || response.body === null) throw new DownloadError("network", `${file.path}: HTTP ${response.status}`);
    await mkdir(path.dirname(target), { recursive: true });
    const out = await open(part, "w");
    const hash = createHash("sha256");
    let size = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(timer);
        timer = setTimeout(() => stalled.abort(), STALL_MS);
        size += value.byteLength;
        if (size > file.size) {
          await reader.cancel().catch(() => undefined);
          throw new DownloadError("check", `${file.path}: longer than expected`);
        }
        hash.update(value);
        await out.writeFile(value).catch((error: unknown) => {
          throw new DownloadError("disk", `${file.path}: ${String(error)}`);
        });
        received(value.byteLength);
      }
    } finally {
      await out.close();
    }
    if (size !== file.size || hash.digest("hex") !== file.sha256) throw new DownloadError("check", `${file.path}: not the expected file`);
    await rename(part, target);
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    if (error instanceof DownloadError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "";
    throw new DownloadError(/^(ENOSPC|EACCES|EPERM|EROFS|EDQUOT)$/.test(code) ? "disk" : "network", `${file.path}: ${String(error)}`);
  } finally {
    clearTimeout(timer);
  }
};

/** Puts every one of `files` into `folder`; `onProgress` gets the bytes there so far. Throws a `DownloadError`. */
export const downloadModel = async (
  folder: string,
  files: readonly ModelFile[],
  options: { readonly fetcher: typeof fetch; readonly signal: AbortSignal; readonly onProgress: (received: number) => void },
): Promise<void> => {
  let there = 0;
  for (const file of files) {
    if (options.signal.aborted) throw new DownloadError("network", "stopped");
    const target = path.join(folder, file.path);
    if (await isComplete(target, file)) {
      there += file.size;
      options.onProgress(there);
      continue;
    }
    const before = there;
    await downloadFile(target, file, options.fetcher, options.signal, (bytes) => {
      there += bytes;
      options.onProgress(there);
    });
    there = before + file.size;
  }
};
