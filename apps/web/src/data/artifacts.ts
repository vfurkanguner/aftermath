import type { ArtifactKind, Artifact, ArtifactDetail } from "@aftermath/contracts";
import { useCallback, useSyncExternalStore } from "react";
import { call } from "./connection";

/*
 * Artifacts in the renderer: each project's list and each artifact's versions, read from the server
 * when something shows them and again when an agent publishes or someone changes one (`artifactPublished`). Only agents
 * change artifacts, so nothing here writes.
 */

type Load = "idle" | "loading" | "done" | "failed";
export interface ArtifactList {
  readonly list: readonly Artifact[];
  readonly load: Load;
}
export interface ArtifactState {
  readonly detail: ArtifactDetail | null;
  readonly load: Load;
  /** The server has no such artifact (its project was removed). */
  readonly gone: boolean;
}

const NO_LIST: ArtifactList = { list: [], load: "idle" };
const NO_ARTIFACT: ArtifactState = { detail: null, load: "idle", gone: false };
const lists = new Map<string, ArtifactList>();
const details = new Map<string, ArtifactState>();
const listeners = new Set<() => void>();
let version = 0;

const emit = (): void => {
  version++;
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Loads in flight. One asked for meanwhile runs after it: the first may have read before a publish. */
const running = new Map<string, { again: boolean; readonly done: Promise<void> }>();
const once = (key: string, load: () => Promise<void>): Promise<void> => {
  const cur = running.get(key);
  if (cur !== undefined) {
    cur.again = true;
    return cur.done;
  }
  const loop = async (): Promise<void> => {
    try {
      do {
        const mine = running.get(key);
        if (mine !== undefined) mine.again = false;
        await load();
      } while (running.get(key)?.again === true);
    } finally {
      running.delete(key);
    }
  };
  // Started a tick later, so the entry is there before the loop looks for it.
  const done = Promise.resolve().then(loop);
  running.set(key, { again: false, done });
  return done;
};

/** Every project's list, in place of a project's id. */
export const ALL_PROJECTS = "";

export const loadArtifacts = (projectId: string): Promise<void> =>
  once(`list:${projectId}`, async () => {
    lists.set(projectId, { ...(lists.get(projectId) ?? NO_LIST), load: "loading" });
    emit();
    const r = await call((c) => c.ListArtifacts(projectId === ALL_PROJECTS ? {} : { projectId }));
    lists.set(projectId, r.ok ? { list: r.value, load: "done" } : { ...(lists.get(projectId) ?? NO_LIST), load: "failed" });
    emit();
  });

const notFound = (error: unknown): boolean => typeof error === "object" && error !== null && (("reason" in error && error.reason === "not-found") || ("_tag" in error && error._tag === "NotFound"));

export const loadArtifact = (id: string): Promise<void> =>
  once(`one:${id}`, async () => {
    details.set(id, { ...(details.get(id) ?? NO_ARTIFACT), load: "loading" });
    emit();
    const r = await call((c) => c.GetArtifact({ id }));
    details.set(id, r.ok ? { detail: r.value, load: "done", gone: false } : { ...(details.get(id) ?? NO_ARTIFACT), load: "failed", gone: notFound(r.error) });
    emit();
  });

/** An agent published, renamed or deleted `id`: whatever shows it, or its project's list, reads it again. */
export const artifactPublished = async (id: string): Promise<void> => {
  await loadArtifact(id);
  const projectId = details.get(id)?.detail?.artifact.projectId;
  // One deleted before its details were read is still in the list that holds it.
  await Promise.all([...lists].filter(([key, l]) => key === projectId || key === ALL_PROJECTS || l.list.some((a) => a.id === id)).map(([key]) => loadArtifacts(key)));
};

/** A project's artifacts, the newest first; read again by each view that starts showing them. */
export const useArtifacts = (projectId: string): ArtifactList => {
  const sub = useCallback(
    (cb: () => void) => {
      const off = subscribe(cb);
      void loadArtifacts(projectId);
      return off;
    },
    [projectId],
  );
  return useSyncExternalStore(sub, () => lists.get(projectId) ?? NO_LIST);
};

export const useArtifact = (id: string): ArtifactState => {
  const sub = useCallback(
    (cb: () => void) => {
      const off = subscribe(cb);
      void loadArtifact(id);
      return off;
    },
    [id],
  );
  return useSyncExternalStore(sub, () => details.get(id) ?? NO_ARTIFACT);
};

/** Re-renders with any artifact's change (the tab strip's titles). */
export const useArtifactsVersion = (): number => useSyncExternalStore(subscribe, () => version);

/** An artifact's title as held now, or null. */
export const artifactTitle = (id: string): string | null => details.get(id)?.detail?.artifact.title ?? null;

/** What an artifact is, as held now. */
export const artifactKindOf = (id: string): ArtifactKind | undefined => details.get(id)?.detail?.artifact.kind;
