import { type ChildProcess, spawn } from "node:child_process";

/*
 * Ends the agent CLIs when this server dies without running any code (SIGKILL, a crash, a power
 * user's `kill -9` on the app). A CLI that is running a command does not look at its closed stdin
 * until that command ends, so it (and the command) would go on for minutes, unseen.
 *
 * The device and `dns-sd` guards' pattern: one `/bin/sh` in a session of its own that reads our pipe.
 * The server writes `+ <pid>` for each agent child and `- <pid>` when it exits. At EOF (the server is
 * gone, however it went) the guard ends each child still listed and everything below it: SIGTERM,
 * then SIGKILL after a second to what is left.
 *
 * Identity: nothing is found by name. The guard notes a child's start time when it is listed, and
 * signals a pid only while `ps` still shows that start time, so a reused number is never hit; what
 * is below a child is found by `ppid` in the same `ps`. The next boot's sweep (`agent-pids.ts`)
 * stays as the floor, for a guard that was killed too.
 *
 * Not on Windows, which has no `/bin/sh`.
 */

const SH = "/bin/sh";
/** The guard's `$0`, so `ps` says what it is. */
export const AGENT_GUARD_ARGV0 = "aftermath-agent-guard";

/**
 * `tree <rows>`: `<pid> <start time>` of every row that is still that process, and of all below it.
 * One line, like the other guards: `ps` then shows the guard on one row.
 */
const GUARD = [
  `trap '' TERM INT HUP`,
  `started() { echo $(ps -o lstart= -p "$1"); }`,
  `tree() { { printf '%s\\n' "$1"; echo =; ps -axo pid=,ppid=,lstart=; } | awk '` +
    `$0 == "=" { table = 1; next } ` +
    `NF < 6 { next } ` +
    `!table { want[$1] = $2 " " $3 " " $4 " " $5 " " $6; next } ` +
    `{ up[$1] = $2; at[$1] = $3 " " $4 " " $5 " " $6 " " $7 } ` +
    `END { for (p in want) if (at[p] == want[p]) hit[p] = 1; ` +
    `do { more = 0; for (p in up) if (!(p in hit) && (up[p] in hit)) { hit[p] = 1; more = 1 } } while (more); ` +
    `for (p in hit) if (p > 1) print p, at[p] }'; }`,
  `end() { printf '%s\\n' "$2" | while read -r pid at; do [ -n "$pid" ] && kill "-$1" "$pid" 2>/dev/null; done; }`,
  `rows=`,
  `while read -r op pid; do case "$op" in ` +
    `+) at=$(started "$pid"); [ -n "$at" ] && rows=$(printf '%s\\n%s' "$rows" "$pid $at");; ` +
    `-) rows=$(printf '%s\\n' "$rows" | grep -v "^$pid ");; esac; done`,
  `[ -n "$rows" ] || exit 0`,
  `found=$(tree "$rows")`,
  `[ -n "$found" ] || exit 0`,
  `end TERM "$found"`,
  `sleep 1`,
  `end KILL "$(tree "$found")"`,
].join("; ");

export interface AgentGuard {
  readonly add: (pid: number) => void;
  readonly remove: (pid: number) => void;
  /** Closes the guard's pipe, as this server's death would: it ends what is still listed. */
  readonly close: () => void;
}

export const makeAgentGuard = (log: (line: string) => void): AgentGuard => {
  const listed = new Set<number>();
  let guard: ChildProcess | undefined;

  const start = (): void => {
    const child = spawn(SH, ["-c", GUARD, AGENT_GUARD_ARGV0], {
      // A session of its own: what signals the server's group never reaches the guard.
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    guard = child;
    const gone = (): void => {
      if (guard === child) guard = undefined;
    };
    child.once("exit", gone);
    child.once("error", (error) => {
      gone();
      log(`agent guard failed (${"code" in error ? String(error.code) : error.name})`);
    });
    child.stdin?.on("error", gone);
    // It never keeps this process running.
    child.unref();
    (child.stdin as { unref?: () => void } | null)?.unref?.();
    for (const pid of listed) child.stdin?.write(`+ ${pid}\n`);
  };

  return {
    add: (pid) => {
      if (process.platform === "win32") return;
      listed.add(pid);
      if (guard === undefined) start();
      else guard.stdin?.write(`+ ${pid}\n`);
    },
    remove: (pid) => {
      if (listed.delete(pid)) guard?.stdin?.write(`- ${pid}\n`);
    },
    close: () => {
      guard?.stdin?.end();
      guard = undefined;
    },
  };
};
