import { chmodSync, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { bwrapWorks } from "../sandbox/suite-sandbox.js";
import { healthOf } from "./client.js";
import { bytesText, type Ctx, freeDisk } from "./status.js";

/*
 * `aftermath doctor`: what an own server needs, checked. `--fix` repairs what is safe: the secrets
 * folder's and files' permissions (never a symlink or a file of another user), and VACUUM of the
 * database while the server is stopped. Nothing here reads a secret's value.
 */

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  readonly name: string;
  readonly level: CheckLevel;
  readonly detail: string;
  /** What --fix did, when it did something. */
  readonly fixed?: string | undefined;
}

export const GIT_MIN: readonly [number, number] = [2, 46];
const GB = 1024 ** 3;
const DISK_FAIL_BYTES = 1 * GB;
const DISK_WARN_BYTES = 5 * GB;
const DB_WARN_BYTES = 2 * GB;

export const gitCheck = (ctx: Ctx): Check => {
  const r = ctx.sys.run("git", ["--version"]);
  const m = /(\d+)\.(\d+)/.exec(r.stdout);
  if (r.status !== 0 || m === null) return { name: "git", level: "fail", detail: "git not found (install git 2.46 or later)" };
  const [major, minor] = [Number(m[1]), Number(m[2])];
  const ok = major > GIT_MIN[0] || (major === GIT_MIN[0] && minor >= GIT_MIN[1]);
  return { name: "git", level: ok ? "ok" : "fail", detail: ok ? `git ${major}.${minor}` : `git ${major}.${minor}: worktrees need 2.46 or later` };
};

export const bubblewrapCheck = (ctx: Ctx): Check => {
  if (ctx.sys.platform !== "linux") return { name: "bubblewrap", level: "ok", detail: "not needed here (macOS sandboxes with seatbelt)" };
  const version = ctx.sys.run("bwrap", ["--version"]);
  if (version.status !== 0) return { name: "bubblewrap", level: "fail", detail: "bwrap not found: install bubblewrap (sandboxed card runs fail without it)" };
  const works = bwrapWorks((file, args) => ctx.sys.run(file, args, { timeoutMs: 10_000 }));
  return works
    ? { name: "bubblewrap", level: "ok", detail: version.stdout.trim() }
    : {
        name: "bubblewrap",
        level: "fail",
        detail: "bwrap cannot make user namespaces (Docker: --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined; Ubuntu: sysctl kernel.apparmor_restrict_unprivileged_userns=0)",
      };
};

export const claudeCheck = (ctx: Ctx): Check => {
  const r = ctx.sys.run("claude", ["--version"], { timeoutMs: 15_000 });
  return r.status === 0
    ? { name: "claude", level: "ok", detail: `Claude Code ${r.stdout.trim()}` }
    : { name: "claude", level: "fail", detail: "the Claude Code CLI is not on PATH (agents cannot run)" };
};

const LOOSE = 0o077;

/** The secrets folder 0700 and each file in it 0600, owned by this user; `fix` tightens them. */
export const secretsCheck = (ctx: Ctx, fix: boolean): Check => {
  const dir = ctx.secretsDir;
  const name = "secrets";
  const uid = ctx.sys.uid;
  if (!existsSync(dir)) return { name, level: "warn", detail: "no secrets folder yet (the first aftermath serve makes it)" };
  const problems: string[] = [];
  const fixed: string[] = [];
  const visit = (path: string, label: string, mode: number): void => {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return void problems.push(`${label} is a symlink (remove it)`);
    if (uid !== undefined && st.uid !== uid) return void problems.push(`${label} belongs to another user`);
    if ((st.mode & LOOSE) !== 0) {
      if (fix) {
        chmodSync(path, mode);
        fixed.push(`${label} → ${mode.toString(8)}`);
      } else problems.push(`${label} is readable by others (chmod ${mode.toString(8)}; or doctor --fix)`);
    }
  };
  visit(dir, "the secrets folder", 0o700);
  if (lstatSync(dir).isDirectory()) {
    for (const entry of readdirSync(dir)) visit(join(dir, entry), entry, 0o600);
  }
  const fixedText = fixed.length === 0 ? undefined : `tightened ${fixed.join(", ")}`;
  return problems.length === 0
    ? { name, level: "ok", detail: "folder 0700, files 0600", fixed: fixedText }
    : { name, level: "fail", detail: problems.join("; "), fixed: fixedText };
};

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** VACUUM through node:sqlite (Node 22.13+); undefined when it worked, else why not. */
export type Vacuum = (dbPath: string) => Promise<string | undefined>;

export const nodeSqliteVacuum: Vacuum = async (dbPath) => {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
    } finally {
      db.close();
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "VACUUM failed";
  }
};

export const dbCheck = async (ctx: Ctx, fix: boolean, vacuum: Vacuum = nodeSqliteVacuum): Promise<Check> => {
  const path = join(ctx.settings.dataDir, DB_FILE);
  const name = "database";
  if (!existsSync(path)) return { name, level: "ok", detail: "no database yet (made at the first start)" };
  const size = () => sizeOf(path) + sizeOf(`${path}-wal`);
  const before = size();
  const level = before > DB_WARN_BYTES ? "warn" : "ok";
  const detail = `${bytesText(before)} (${path})`;
  if (!fix) return { name, level, detail };
  if ((await healthOf(ctx.sys.fetch, ctx.settings.port)) !== "down") {
    return { name, level, detail, fixed: "VACUUM skipped: stop the server first (aftermath service uninstall, or stop aftermath serve), then doctor --fix" };
  }
  const problem = await vacuum(path);
  if (problem !== undefined) return { name, level: "warn", detail, fixed: `VACUUM failed: ${problem}` };
  return { name, level: "ok", detail: `${bytesText(size())} (${path})`, fixed: `VACUUM: ${bytesText(before)} → ${bytesText(size())}` };
};

export const diskCheck = (ctx: Ctx): Check => {
  const d = freeDisk(ctx.settings.dataDir);
  if (d === null) return { name: "disk", level: "warn", detail: "free space unknown" };
  const level = d.freeBytes < DISK_FAIL_BYTES ? "fail" : d.freeBytes < DISK_WARN_BYTES ? "warn" : "ok";
  return { name: "disk", level, detail: `${bytesText(d.freeBytes)} free (${d.path})` };
};

export const runDoctor = async (ctx: Ctx, fix: boolean, vacuum?: Vacuum): Promise<ReadonlyArray<Check>> => [
  gitCheck(ctx),
  bubblewrapCheck(ctx),
  claudeCheck(ctx),
  secretsCheck(ctx, fix),
  await dbCheck(ctx, fix, vacuum),
  diskCheck(ctx),
];

const MARK: Record<CheckLevel, string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };

export const doctorText = (checks: ReadonlyArray<Check>): string =>
  checks.map((c) => `${MARK[c.level]}  ${c.name.padEnd(11)} ${c.detail}${c.fixed === undefined ? "" : `\n      fixed: ${c.fixed}`}`).join("\n");
