import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { isMovePartName, MOVE_ID } from "@aftermath/contracts";

/*
 * Thread move staging (spec §Transport, "Bytes"): each move's parts are files under
 * `<dataDir>/moves/{out,in}/<moveId>/parts/`. A part is written only at the end of what is already
 * there (so a dropped transfer resumes from the bytes on disk), never past its declared size, and
 * counts as received once its size matches and its SHA-256 is the manifest's.
 */

export const MOVES_DIR = "moves";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export const stagingDir = (dataDir: string, direction: "out" | "in", moveId: string): string => {
  if (!MOVE_ID.test(moveId)) throw new Error("unsafe move id");
  return join(dataDir, MOVES_DIR, direction, moveId);
};

export const partPath = (staging: string, name: string): string => {
  if (!isMovePartName(name)) throw new Error("unsafe part name");
  return join(staging, "parts", name);
};

export const ensureStaging = async (staging: string): Promise<void> => {
  await mkdir(join(staging, "parts"), { recursive: true, mode: DIR_MODE });
};

export const removeStaging = (staging: string): Promise<void> => rm(staging, { recursive: true, force: true });

/** The part's bytes on disk (0 when absent). */
export const sizeOf = async (path: string): Promise<number> => {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
};

export const sha256File = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.once("error", reject);
    input.once("end", () => resolve(hash.digest("hex")));
  });

export type AppendResult = { readonly ok: true; readonly size: number } | { readonly ok: false; readonly size: number; readonly why: "offset" | "too-large" | "aborted" };

/**
 * Appends `input` to `path` at `offset`, which must be the file's current size; stops (and keeps
 * what it wrote) when the source ends early, and refuses to grow past `max`. `onBytes` hears each
 * chunk written (progress).
 */
export const appendAt = async (path: string, offset: number, max: number, input: Readable, onBytes: (n: number) => void = () => {}): Promise<AppendResult> => {
  const current = await sizeOf(path);
  if (current !== offset) {
    input.resume();
    return { ok: false, size: current, why: "offset" };
  }
  const handle = await open(path, "a", FILE_MODE);
  let size = current;
  try {
    return await new Promise<AppendResult>((resolve) => {
      let writing = Promise.resolve();
      let done = false;
      const finish = (result: AppendResult) => {
        if (done) return;
        done = true;
        writing.then(() => resolve(result), () => resolve({ ok: false, size, why: "aborted" }));
      };
      input.on("data", (chunk: Buffer) => {
        if (done) return;
        if (size + chunk.length > max) {
          input.destroy();
          finish({ ok: false, size, why: "too-large" });
          return;
        }
        size += chunk.length;
        input.pause();
        writing = writing
          .then(() => handle.write(chunk))
          .then(() => {
            onBytes(chunk.length);
            input.resume();
          });
      });
      input.once("end", () => finish({ ok: true, size }));
      input.once("error", () => finish({ ok: false, size, why: "aborted" }));
      input.once("close", () => finish({ ok: false, size, why: "aborted" }));
    });
  } finally {
    await handle.close();
  }
};

/** Whether the staged part is complete and matches; a complete part with the wrong hash is deleted. */
export const verifyPart = async (path: string, size: number, sha256: string): Promise<"ok" | "short" | "bad"> => {
  const have = await sizeOf(path);
  if (have < size) return "short";
  if (have > size || (await sha256File(path)) !== sha256) {
    await rm(path, { force: true });
    return "bad";
  }
  return "ok";
};
