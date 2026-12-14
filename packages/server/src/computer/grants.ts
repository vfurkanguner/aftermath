import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  COMPUTER_AUDIT_SHOWN,
  type ComputerAuditEntry,
  type ComputerGrant,
  type ComputerTier,
  type ComputerUseState,
  computerTierOf,
} from "@aftermath/contracts";

/*
 * Computer use (card 2026-12-11): which apps each chat may use, and the record of what was done.
 *
 * Grants live in memory, per chat (thread id): they last for the chat until the owner revokes one
 * or Aftermath's server restarts (a restart asks again). Only the approval gate adds them, from
 * the owner's answer to `computer_request_access`; the tool itself never grants anything, so a
 * call that skipped the gate gets no access. The tier is computed here from the bundle id, never
 * taken from the agent.
 *
 * Every action (and every refusal) is appended to the audit file, one JSON line each, and the
 * newest are kept in memory for Settings.
 */

type Listener = (state: ComputerUseState) => void;

const grants = new Map<string, Map<string, ComputerGrant>>();
let recent: ComputerAuditEntry[] = [];
let auditFile: string | undefined;
const listeners = new Set<Listener>();
/** The Settings switch as the server last saw it (`setComputerEnabled`); grants are made only while on. */
let enabled = true;

const key = (bundleId: string): string => bundleId.toLowerCase();

export const computerState = (): ComputerUseState => ({
  grants: [...grants.values()].flatMap((m) => [...m.values()]),
  audit: recent,
});

const publish = (): void => {
  const state = computerState();
  for (const l of listeners) {
    try {
      l(state);
    } catch {
      // A listener's failure never stops an action.
    }
  }
};

/** Settings' stream: called with the state on every change. */
export const onComputerChange = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * The gate, after the owner approved: grants `bundleIds` (those with a tier) to `threadId`. An app
 * already granted keeps its first grant time. Returns what was granted.
 */
export const grantComputerApps = (threadId: string, bundleIds: ReadonlyArray<string>, now = new Date()): ReadonlyArray<ComputerGrant> => {
  // An ask answered after the switch went off grants nothing.
  if (!enabled) return [];
  const forChat = grants.get(threadId) ?? new Map<string, ComputerGrant>();
  const added: ComputerGrant[] = [];
  for (const bundleId of bundleIds) {
    const tier = computerTierOf(bundleId);
    if (tier === null) continue;
    const existing = forChat.get(key(bundleId));
    const grant = existing ?? { threadId, bundleId, tier, grantedAt: now.toISOString() };
    forChat.set(key(bundleId), grant);
    added.push(grant);
  }
  if (forChat.size > 0) grants.set(threadId, forChat);
  if (added.length > 0) publish();
  return added;
};

/** The tier `threadId` holds for `bundleId`, or undefined when it holds none. */
export const grantedTier = (threadId: string, bundleId: string): ComputerTier | undefined =>
  grants.get(threadId)?.get(key(bundleId))?.tier;

export const grantsOf = (threadId: string): ReadonlyArray<ComputerGrant> => [...(grants.get(threadId)?.values() ?? [])];

/** The owner's Revoke: ends at once (the next call is refused). */
export const revokeComputerApp = (threadId: string, bundleId: string): void => {
  const forChat = grants.get(threadId);
  if (forChat === undefined || !forChat.delete(key(bundleId))) return;
  if (forChat.size === 0) grants.delete(threadId);
  publish();
};

/** A deleted chat's grants end with it. */
export const revokeComputerChat = (threadId: string): void => {
  if (grants.delete(threadId)) publish();
};

/**
 * "Let Claude use other apps" turned off: every chat's grants end, so turning it back on never
 * brings old grants back without new approvals.
 */
export const setComputerEnabled = (on: boolean): void => {
  enabled = on;
  if (on || grants.size === 0) return;
  grants.clear();
  publish();
};

/** The audit file's size at start past which it is set aside (`.1`, the one before replaced). */
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;
/** How much of its end is read back at start: far more than the newest lines shown. */
const AUDIT_TAIL_BYTES = 64 * 1024;

/** The last `bytes` of the file (whole lines only, the first partial one dropped). */
const tailOf = (path: string, bytes: number): string => {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
};

/**
 * Where the audit is appended (under the data dir); its newest lines are read back at start, from
 * its end only. A file grown past `AUDIT_ROTATE_BYTES` is set aside first (one old file kept).
 */
export const setComputerAuditFile = (path: string | undefined): void => {
  auditFile = path;
  recent = [];
  if (path === undefined) return;
  try {
    const text = tailOf(path, AUDIT_TAIL_BYTES);
    if (statSync(path).size > AUDIT_ROTATE_BYTES) renameSync(path, `${path}.1`);
    const lines = text.trim().split("\n").slice(-COMPUTER_AUDIT_SHOWN);
    recent = lines
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as ComputerAuditEntry];
        } catch {
          return [];
        }
      })
      .reverse();
  } catch {
    // No audit yet.
  }
};

const DETAIL_MAX = 300;

/** Records one action (done or refused). Never throws: a full disk never blocks Stop or a refusal. */
export const auditComputer = (entry: Omit<ComputerAuditEntry, "at" | "detail"> & { detail?: string }, now = new Date()): ComputerAuditEntry => {
  const line: ComputerAuditEntry = {
    at: now.toISOString(),
    threadId: entry.threadId,
    bundleId: entry.bundleId,
    action: entry.action,
    ok: entry.ok,
    detail: (entry.detail ?? "").replace(/[\r\n]+/g, " ").slice(0, DETAIL_MAX),
  };
  recent = [line, ...recent].slice(0, COMPUTER_AUDIT_SHOWN);
  if (auditFile !== undefined) {
    try {
      mkdirSync(dirname(auditFile), { recursive: true });
      appendFileSync(auditFile, `${JSON.stringify(line)}\n`);
    } catch {
      console.error("[server] computer use: audit line not written");
    }
  }
  publish();
  return line;
};

/** Tests only. */
export const resetComputerUse = (): void => {
  grants.clear();
  recent = [];
  auditFile = undefined;
  listeners.clear();
  enabled = true;
};
