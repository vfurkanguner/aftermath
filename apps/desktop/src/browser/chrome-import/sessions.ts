import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Session } from "electron";
import type { ChromeImportFailure, ChromeImportResult, ChromeImportStatus } from "../../ipc.js";
import { type ChromeCookie, ChromeImportError, checkChromeProfile, chromeKeyAsync, readChromeCookies } from "./chrome.js";

/*
 * Chrome session import (card 2026-12-14), the Electron side: the cookies read from Chrome go into
 * the chosen projects' browser partitions with Electron's cookie API (Electron keeps the partition
 * encrypted at rest). What was imported is remembered by name and URL only (never a value), in
 * `<dataDir>/browser-sessions.json`, so Remove can take exactly those cookies out again.
 */

export const MANIFEST_FILE = "browser-sessions.json";
/** The most sites one import names (the renderer's list is the profile's own). */
export const SITES_MAX = 5000;
const KEYCHAIN_TIMEOUT_MS = 120_000;

interface Entry {
  readonly url: string;
  readonly name: string;
}

interface Manifest {
  readonly status: ChromeImportStatus;
  readonly entries: readonly Entry[];
}

const EMPTY: Manifest = { status: { lastImport: null, projects: [] }, entries: [] };

export interface ChromeImportDeps {
  readonly dataDir: string;
  /** Chrome's data folder. */
  readonly chromeDir: () => string;
  /** The "Chrome Safe Storage" password (the Keychain prompt), or an injected one in tests. */
  readonly password: () => Promise<string>;
  /** The project's browser session. */
  readonly sessionOf: (projectId: string) => Session;
}

/** The Keychain's "Chrome Safe Storage" password; macOS shows its own prompt. Never logged. */
export const keychainChromePassword = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", "Chrome Safe Storage"],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout) => {
        const password = typeof stdout === "string" ? stdout.replace(/\n$/, "") : "";
        if (error || password === "") reject(new KeychainDenied());
        else resolve(password);
      },
    );
  });

export class KeychainDenied extends Error {
  constructor() {
    super("keychain-denied");
    this.name = "KeychainDenied";
  }
}

/** The URL Electron's cookie API takes for a stored cookie (host without its dot, the cookie's path). */
export const cookieUrl = (c: Pick<ChromeCookie, "host" | "path" | "secure">): string =>
  `${c.secure ? "https" : "http"}://${c.host.replace(/^\./, "")}${c.path.startsWith("/") ? c.path : `/${c.path}`}`;

/**
 * How long an imported Chrome session cookie (no expiry) lasts. Chrome keeps those across restarts
 * (session restore), so the sign-in survives there; set without an expiry, Electron would drop it at
 * Aftermath's quit while the manifest and the pane still said "Signed in from Chrome".
 */
export const SESSION_COOKIE_TTL_S = 14 * 24 * 60 * 60;

/** Electron's `cookies.set` details for one Chrome cookie (a host-only cookie names no domain). */
export const cookieDetails = (c: ChromeCookie, nowS: number = Date.now() / 1000): Electron.CookiesSetDetails => ({
  url: cookieUrl(c),
  name: c.name,
  value: c.value,
  ...(c.host.startsWith(".") ? { domain: c.host } : {}),
  path: c.path,
  secure: c.secure,
  httpOnly: c.httpOnly,
  sameSite: c.sameSite,
  expirationDate: c.expires ?? Math.floor(nowS) + SESSION_COOKIE_TTL_S,
});

export class ChromeImporter {
  private busy: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ChromeImportDeps) {}

  private file(): string {
    return path.join(this.deps.dataDir, MANIFEST_FILE);
  }

  private load(): Manifest {
    try {
      const m = JSON.parse(readFileSync(this.file(), "utf8")) as Manifest;
      return Array.isArray(m.entries) && typeof m.status === "object" && m.status !== null && Array.isArray(m.status.projects) ? m : EMPTY;
    } catch {
      return EMPTY;
    }
  }

  private save(m: Manifest): void {
    mkdirSync(this.deps.dataDir, { recursive: true });
    const tmp = `${this.file()}.tmp`;
    writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
    renameSync(tmp, this.file());
  }

  status(): ChromeImportStatus {
    return this.load().status;
  }

  /** One at a time: an import and a Remove never interleave. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.busy.then(work, work);
    this.busy = next.catch(() => undefined);
    return next;
  }

  private async clear(m: Manifest): Promise<void> {
    const BATCH = 64;
    await Promise.all(
      m.status.projects.map(async (projectId) => {
        const ses = this.deps.sessionOf(projectId);
        for (let i = 0; i < m.entries.length; i += BATCH) {
          const chunk = m.entries.slice(i, i + BATCH);
          await Promise.all(chunk.map((e) => ses.cookies.remove(e.url, e.name).catch(() => undefined)));
        }
        await ses.cookies.flushStore().catch(() => undefined);
      }),
    );
  }

  /** Takes every imported cookie out of every partition it went into. */
  remove(): Promise<ChromeImportStatus> {
    return this.serial(async () => {
      await this.clear(this.load());
      this.save(EMPTY);
      return EMPTY.status;
    });
  }

  /**
   * Imports the profile's cookies of `sites` (`null`: all) into `projectIds`' partitions, replacing
   * any earlier import. The Keychain is asked only after Chrome's lock and the profile check out.
   */
  run(profileDir: string, profileName: string, sites: readonly string[] | null, projectIds: readonly string[]): Promise<ChromeImportResult> {
    return this.serial(async (): Promise<ChromeImportResult> => {
      const root = this.deps.chromeDir();
      try {
        // Refuse a locked or missing profile before the Keychain prompt.
        checkChromeProfile(root, profileDir);
        const password = await this.deps.password();
        const key = await chromeKeyAsync(password);
        const read = await readChromeCookies(root, profileDir, key, sites === null ? null : new Set(sites));
        if (read.cookies.length === 0 && read.skipped.unreadable > 0) return { ok: false, reason: "no-key" };
        const previous = this.load();
        await this.clear(previous);
        const prepared = read.cookies.map((c) => ({
          details: cookieDetails(c),
          url: cookieUrl(c),
          name: c.name,
        }));
        const entries = new Map<string, Entry>();
        const succeeded = new Array<boolean>(prepared.length).fill(false);
        let imported = 0;
        let refused = 0;
        const BATCH = 64;
        const firstProjectId = projectIds[0];
        await Promise.all(
          projectIds.map(async (projectId) => {
            const ses = this.deps.sessionOf(projectId);
            const isFirst = projectId === firstProjectId;
            for (let i = 0; i < prepared.length; i += BATCH) {
              const end = Math.min(i + BATCH, prepared.length);
              const indices = Array.from({ length: end - i }, (_, k) => i + k);
              await Promise.all(
                indices.map(async (idx) => {
                  try {
                    await ses.cookies.set(prepared[idx]!.details);
                    succeeded[idx] = true;
                    if (isFirst) imported++;
                  } catch {
                    if (isFirst) refused++;
                  }
                }),
              );
            }
            await ses.cookies.flushStore().catch(() => undefined);
          }),
        );
        for (let i = 0; i < prepared.length; i += 1) {
          if (!succeeded[i]) continue;
          const item = prepared[i]!;
          entries.set(`${item.url}\n${item.name}`, { url: item.url, name: item.name });
        }
        const status: ChromeImportStatus = {
          lastImport: {
            at: Date.now(),
            profileDir,
            profileName,
            sites: sites === null ? null : [...sites],
            cookies: imported,
          },
          projects: [...projectIds],
        };
        this.save({ status, entries: [...entries.values()] });
        return {
          ok: true,
          status,
          imported,
          skipped: { ...read.skipped, refused },
        };
      } catch (error) {
        return { ok: false, reason: failureOf(error) };
      }
    });
  }
}

const failureOf = (error: unknown): ChromeImportFailure =>
  error instanceof ChromeImportError ? error.code : error instanceof KeychainDenied ? "keychain-denied" : "failed";
