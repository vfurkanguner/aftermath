import { type Stats, unwatchFile, watchFile } from "node:fs";
import type { EditorFileChange } from "@aftermath/contracts";
import { currentEtag } from "./files.js";

/*
 * The Editor's watch on its open files (2026-12-10): when an agent (or anything) changes one, the
 * panel hears the new etag and reloads a clean tab or shows the conflict bar on a dirty one. Stat
 * polling (`watchFile`), not `fs.watch`: it survives the rename-over saves editors and agents do,
 * and a handful of open files costs nothing. Each path's etag is sent once at the start (closing
 * the gap between the panel's read and this watch), then on every change of its bytes.
 */

export const WATCH_INTERVAL_MS = 500;

export interface WatchedFile {
  readonly rel: string;
  readonly abs: string;
}

/** Starts watching; `emit` gets each change. Returns the stop. */
export const watchFiles = (files: ReadonlyArray<WatchedFile>, emit: (change: EditorFileChange) => void): (() => void) => {
  const last = new Map<string, string | null>();
  let stopped = false;
  const check = async (f: WatchedFile, initial: boolean) => {
    const etag = await currentEtag(f.abs);
    if (stopped) return;
    if (!initial && last.has(f.rel) && last.get(f.rel) === etag) return;
    last.set(f.rel, etag);
    emit({ path: f.rel, etag });
  };
  const listeners = files.map((f) => {
    const listener = (cur: Stats, prev: Stats) => {
      if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size && cur.ino === prev.ino && cur.nlink === prev.nlink) return;
      void check(f, false);
    };
    watchFile(f.abs, { interval: WATCH_INTERVAL_MS, persistent: false }, listener);
    void check(f, true);
    return { abs: f.abs, listener };
  });
  return () => {
    stopped = true;
    for (const l of listeners) unwatchFile(l.abs, l.listener);
  };
};
