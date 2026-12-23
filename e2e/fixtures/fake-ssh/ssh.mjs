#!/usr/bin/env node
/*
 * AFT-525 e2e: a stand-in for the system `ssh`, so no test ever dials a real host. It takes the
 * command line Aftermath builds (`-F`, `-o`, `-T`, `-N`, `-L`, `--`, alias, command) and:
 *
 * - alias `changed-*`: prints OpenSSH's changed-host-key warning and exits 255;
 * - alias `unknown-*`: prints the strict-checking "no host key is known" failure, exits 255;
 * - alias `denied-*`: prints "Permission denied (publickey)." and exits 255;
 * - any other alias is a "remote" on this machine: the command runs in `sh -c` with HOME set to
 *   `$FAKE_SSH_REMOTE_ROOT/<alias>` (stdin passed through), and `-N -L l:127.0.0.1:r` forwards
 *   127.0.0.1:l to 127.0.0.1:r until it is stopped.
 *
 * Remote commands run with this process's env (the app server's, as the shim inherits it: so the
 * fake Worker's URL reaches the remote server) plus `$FAKE_SSH_REMOTE_ENV`, a JSON object for what the
 * remote's own login would set. The remote server itself runs the packaged profile, so the app's
 * AFTERMATH_TEST_* switches that do reach it stay inert there.
 *
 * AFT-647: the remote's `systemctl`, `loginctl` and `launchctl` are the stand-ins in `./bin` (first on
 * its PATH, ahead of a PATH `$FAKE_SSH_REMOTE_ENV` sets; see each for its switches), so no run touches this machine's own systemd or launchd. While
 * the file `$FAKE_SSH_DOWN_FILE` exists the network is down: every new connection is refused (a
 * tunnel already up is the test's to kill).
 *
 * Every call is appended to `$FAKE_SSH_LOG` (one JSON line: pid, alias, options, the forward if any),
 * so a test can check that no tunnel outlives the app.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";

const args = process.argv.slice(2);
const options = [];
let forward;
let noCommand = false;
let i = 0;
for (; i < args.length; i++) {
  const a = args[i];
  if (a === "--") {
    i++;
    break;
  }
  if (a === "-F" || a === "-o") options.push(`${a} ${args[++i]}`);
  else if (a === "-L") forward = args[++i];
  else if (a === "-N") noCommand = true;
  else if (a === "-T") continue;
  else break;
}
const alias = args[i] ?? "";
const command = args.slice(i + 1).join(" ");
if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, `${JSON.stringify({ pid: process.pid, alias, options, forward: forward ?? null, command })}\n`);

if (alias.startsWith("changed-")) {
  process.stderr.write(
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nHost key for " +
      alias +
      " has changed and you have requested strict checking.\nHost key verification failed.\n",
  );
  process.exit(255);
}
if (alias.startsWith("unknown-")) {
  process.stderr.write(`No ED25519 host key is known for ${alias} and you have requested strict checking.\nHost key verification failed.\n`);
  process.exit(255);
}
if (alias.startsWith("denied-")) {
  process.stderr.write(`me@${alias}: Permission denied (publickey).\n`);
  process.exit(255);
}

if (process.env.FAKE_SSH_DOWN_FILE && existsSync(process.env.FAKE_SSH_DOWN_FILE)) {
  process.stderr.write(`ssh: connect to host ${alias} port 22: Connection refused\n`);
  process.exit(255);
}

const home = join(process.env.FAKE_SSH_REMOTE_ROOT ?? "/nonexistent", alias);
mkdirSync(home, { recursive: true });

if (noCommand && forward !== undefined) {
  const [, localPort, , remotePort] = forward.split(":");
  const server = createServer((c) => {
    const r = connect({ host: "127.0.0.1", port: Number(remotePort) });
    c.pipe(r).pipe(c);
    c.on("error", () => r.destroy());
    r.on("error", () => c.destroy());
  });
  server.on("error", (e) => {
    process.stderr.write(`bind [127.0.0.1]:${localPort}: ${e.message}\nCould not request local forwarding.\n`);
    process.exit(255);
  });
  server.listen(Number(localPort), "127.0.0.1");
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
} else {
  const remoteEnv = process.env.FAKE_SSH_REMOTE_ENV ? JSON.parse(process.env.FAKE_SSH_REMOTE_ENV) : {};
  // The remote's login has its own XDG dirs (under its HOME), never the app's scratch ones.
  const { XDG_CONFIG_HOME: _xdg, ...local } = process.env;
  const child = spawn("sh", ["-c", command], { env: { ...local, ...remoteEnv, HOME: home, PATH: `${join(import.meta.dirname, "bin")}:${remoteEnv.PATH ?? process.env.PATH ?? "/usr/bin:/bin"}` }, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 255));
}
