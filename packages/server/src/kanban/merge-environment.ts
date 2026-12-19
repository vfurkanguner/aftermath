import { constants, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

/*
 * AFT-594: what the merge tree lacks that a project's packages need. On a monorepo the merge check
 * ran a DB-backed backend's tests with no `.env` and no Postgres: 71 files failed, main itself could
 * not pass, and every card touching it was held "main is red" for hours. A project declares, in a
 * committed `aftermath.merge.json` at its root (read from the project checkout, main's tree, never
 * from the card's change):
 *
 *   {
 *     "packages": {
 *       "apps/api": { "requires": ["env:apps/api/.env", "tcp:5437", "tcp:127.0.0.1:6381"] },
 *       "apps/legacy": { "skip": "needs a device" }
 *     },
 *     "copy": ["apps/api/.env"]
 *   }
 *
 * - `copy`: gitignored files copied from the project checkout into the merge tree before the checks.
 * - `requires`: verified before the package's affected unit tests run (`env:<path>`: the file is in
 *   the merge tree; `tcp:[host:]port`: something listens there). One missing: the package's tests
 *   are skipped for the environment, with what is missing named, never run and never "main is red".
 * - `skip`: the package's affected unit tests never run in the merge tree (the reason is the note).
 */

/** The project's declaration, at the root of its checkout. */
export const MERGE_ENVIRONMENT_FILE = "aftermath.merge.json";

export interface PackageEnvironment {
  /** Never run in the merge tree: why. */
  readonly skip: string | null;
  readonly requires: ReadonlyArray<string>;
}

export interface MergeEnvironment {
  /** By package folder, relative to the root (`apps/api`). */
  readonly packages: ReadonlyMap<string, PackageEnvironment>;
  /** Gitignored files to copy from the project checkout into the merge tree. */
  readonly copy: ReadonlyArray<string>;
}

export const EMPTY_MERGE_ENVIRONMENT: MergeEnvironment = { packages: new Map(), copy: [] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A relative path that stays inside the root (no `..`, not absolute), normalised; else null. */
const insideRoot = (raw: string): string | null => {
  const p = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (p === "" || isAbsolute(p)) return null;
  const n = normalize(p).replace(/\\/g, "/");
  return n === "." || n === ".." || n.startsWith("../") ? null : n;
};

const REQUIREMENT = /^(?:env:.+|tcp:(?:[\w.-]+:)?\d{1,5})$/;

/** `aftermath.merge.json` as read (null or unreadable: nothing declared; bad entries are dropped). */
export const parseMergeEnvironment = (text: string | null): MergeEnvironment => {
  if (text === null) return EMPTY_MERGE_ENVIRONMENT;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return EMPTY_MERGE_ENVIRONMENT;
  }
  if (!isRecord(raw)) return EMPTY_MERGE_ENVIRONMENT;
  const packages = new Map<string, PackageEnvironment>();
  if (isRecord(raw.packages)) {
    for (const [key, value] of Object.entries(raw.packages)) {
      const dir = insideRoot(key);
      if (dir === null || !isRecord(value)) continue;
      const skip =
        value.skip === true
          ? "declared skipped"
          : typeof value.skip === "string" && value.skip.trim() !== ""
            ? value.skip.trim()
            : null;
      const requires = Array.isArray(value.requires)
        ? value.requires.flatMap((r) => {
            if (typeof r !== "string") return [];
            const t = r.trim();
            if (!REQUIREMENT.test(t)) return [];
            if (!t.startsWith("env:")) return [t];
            const file = insideRoot(t.slice(4));
            return file === null ? [] : [`env:${file}`];
          })
        : [];
      if (skip !== null || requires.length > 0) packages.set(dir, { skip, requires });
    }
  }
  const copy = Array.isArray(raw.copy)
    ? raw.copy.flatMap((c) => (typeof c === "string" ? (insideRoot(c) ?? []) : []))
    : [];
  return { packages, copy: [...new Set(copy)] };
};

/** The declaration in the checkout at `root` (none: nothing declared). */
export const readMergeEnvironment = (root: string): MergeEnvironment => {
  let text: string | null = null;
  try {
    text = readFileSync(join(root, MERGE_ENVIRONMENT_FILE), "utf8");
  } catch {
    text = null;
  }
  return parseMergeEnvironment(text);
};

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
};

/**
 * The folder `relDir` inside `tree`, made when absent, never through a symlink: each part is
 * lstat'ed (a symlink or a non-folder refuses), and the result's real path must stay inside the
 * tree. The tree is the card's merged commit: a tracked symlink there must never point the
 * harness's unsandboxed write outside it. Null: refused.
 */
const safeDirIn = async (tree: string, relDir: string): Promise<string | null> => {
  const realTree = await realpath(tree);
  let dir = realTree;
  for (const part of relDir === "." || relDir === "" ? [] : relDir.split("/")) {
    dir = join(dir, part);
    const st = await lstatOrNull(dir);
    if (st === null) await mkdir(dir);
    else if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  const real = await realpath(dir);
  const rel = relative(realTree, real);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) ? real : null;
};

/**
 * Copies the declared files present in `from` into `to` (same relative path); the ones copied.
 * Review AFT-594: `to` is the card's merged tree and this runs outside the sandbox, so the copy
 * never follows a symlink there: a symlinked folder on the way or at the target refuses the file
 * (left out, so its requirement names it missing). The file is written to a fresh temporary name
 * (exclusive create) in its checked folder, then renamed over the target (a rename replaces the
 * entry, never follows it).
 */
export const copyDeclaredFiles = async (
  from: string,
  to: string,
  copy: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const done: string[] = [];
  for (const rel of copy) {
    try {
      if (!(await stat(join(from, rel))).isFile()) continue;
      const dir = await safeDirIn(to, dirname(rel));
      if (dir === null) continue;
      const target = join(dir, rel.split("/").at(-1)!);
      const existing = await lstatOrNull(target);
      if (existing !== null && !existing.isFile()) continue;
      const temp = join(dir, `.aftermath-copy-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      try {
        await copyFile(join(from, rel), temp, constants.COPYFILE_EXCL);
        await rename(temp, target);
      } catch (e) {
        await rm(temp, { force: true });
        throw e;
      }
      done.push(rel);
    } catch {
      // Absent in the checkout, or refused: its requirement (if declared) names it as missing.
    }
  }
  return done;
};

const listening = (host: string, port: number, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

/** How a requirement is probed (a seam for tests). */
export interface RequirementProbe {
  readonly fileExists: (rel: string) => boolean;
  readonly listening: (host: string, port: number) => Promise<boolean>;
}

export const defaultProbe = (fileExists: (rel: string) => boolean): RequirementProbe => ({
  fileExists,
  listening: (host, port) => listening(host, port, 1000),
});

/** What of `requires` the merge tree lacks, in words (`apps/api/.env missing`), in order. */
export const missingRequirements = async (
  requires: ReadonlyArray<string>,
  probe: RequirementProbe,
): Promise<ReadonlyArray<string>> => {
  const missing: string[] = [];
  for (const r of requires) {
    if (r.startsWith("env:")) {
      const file = r.slice(4);
      if (!probe.fileExists(file)) missing.push(`${file} missing`);
      continue;
    }
    const spec = r.slice(4);
    const at = spec.lastIndexOf(":");
    const host = at === -1 ? "127.0.0.1" : spec.slice(0, at);
    const port = Number(at === -1 ? spec : spec.slice(at + 1));
    if (!(await probe.listening(host, port))) missing.push(`nothing listening on ${host}:${port}`);
  }
  return missing;
};

/**
 * The packages whose affected unit tests the merge tree cannot run, by folder: why (`declared
 * skipped: …`, or what is missing). Only the declared packages are probed.
 */
export const environmentSkips = async (
  env: MergeEnvironment,
  probe: RequirementProbe,
): Promise<ReadonlyMap<string, string>> => {
  const out = new Map<string, string>();
  for (const [dir, pkg] of env.packages) {
    if (pkg.skip !== null) {
      out.set(dir, pkg.skip);
      continue;
    }
    const missing = await missingRequirements(pkg.requires, probe);
    if (missing.length > 0) out.set(dir, missing.join(", "));
  }
  return out;
};

/**
 * A failed check's output that says the environment, not the code, failed it: a refused local
 * service (a database, a cache), a missing `.env`, an unset environment variable. The first such
 * line (clipped), or null. Only to word a red main's hold: a card's failure is still the card's.
 */
const ENVIRONMENT_FAILED: ReadonlyArray<RegExp> = [
  /\bECONNREFUSED\b/,
  /\bCan't reach database server\b/i,
  /\bconnection refused\b/i,
  /\bcould not connect to (?:server|database|redis|postgres)/i,
  /\bENOENT\b.*\.env\b/,
  /\.env(?:\.\w+)? (?:not found|is missing|missing)\b/i,
  /\b(?:missing|undefined|not set|required) (?:required )?env(?:ironment)? var(?:iable)?s?\b/i,
  /\benv(?:ironment)? var(?:iable)?s? \S+ (?:is )?(?:missing|not set|required|undefined)\b/i,
  /\bInvalid environment variables\b/i,
  /\bEnvironment variable not found\b/i,
];

export const environmentFailureLine = (tail: string): string | null => {
  for (const raw of tail.split("\n")) {
    const line = raw.trim();
    if (line !== "" && ENVIRONMENT_FAILED.some((p) => p.test(line)))
      return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
  }
  return null;
};

/**
 * The `why` of a hold whose failing check fails on main too: because of the environment (a line
 * of its output says so) or because of the code.
 */
export const mainRedCause = (label: string, tail: string | null): string => {
  const env = tail === null ? null : environmentFailureLine(tail);
  return env === null
    ? `${label} fails on main too: main's code is red`
    : `${label} fails on main too: the merge tree's environment, not code (${env}); declare the package's requirements in ${MERGE_ENVIRONMENT_FILE}`;
};
