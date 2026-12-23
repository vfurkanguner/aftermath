/*
 * AFT-525: the shell scripts Aftermath runs on an SSH host (`sh -s`, the script on stdin, so nothing
 * is quoted through the remote shell's command line), and the parsing of what they print. Everything
 * lives under `~/.aftermath` there:
 *
 *   ~/.aftermath/server/<version>/   the pinned server release (dist/cli.js), installed once per version
 *   ~/.aftermath/server/current      → the version last started
 *   ~/.aftermath/data/               the server's data (projects, chats, its own secrets)
 *   ~/.aftermath/run/                pid, ports, version and log of the running server
 *
 * The server's endpoint is bound to the remote's loopback (`AFTERMATH_DIRECT_HOST=127.0.0.1`) on a
 * port the OS picks; this Mac reaches it only through `ssh -L`, so nothing opens on the remote's
 * network. Agent credentials there stay the remote user's own: nothing is copied.
 *
 * Every script answers on stdout with `AFTERMATH <key>=<value>` lines; its failures go to stderr and
 * exit with a code naming the step (below).
 */

import { launchdPlist, systemdUnit } from "../cli/service.js";

/** Exit codes the scripts use (ssh's own failures are 255). */
export const BOOTSTRAP_EXIT = { unsupported: 10, install: 11, start: 12 } as const;

/** A release name as the manifest allows it (also keeps it shell-safe). */
export const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const SAFE_SHA = /^[0-9a-f]{64}$/;
const SAFE_URL = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]+$/;

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Finds Node 22+: on PATH (a login shell's, too), else under ~/.aftermath/node. */
const FIND_NODE = `
NODE=""
for c in "$(command -v node 2>/dev/null || true)" "$HOME/.aftermath/node/bin/node" /usr/local/bin/node /opt/homebrew/bin/node; do
  if [ -n "$c" ] && [ -x "$c" ] && "$c" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  c="$($SHELL -lc 'command -v node' 2>/dev/null || true)"
  if [ -n "$c" ] && [ -x "$c" ] && "$c" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then NODE="$c"; fi
fi
`;

/** Step 1: the OS, CPU, Node and the version installed and running. Changes nothing. */
export const probeScript = (): string => `set -u
R="$HOME/.aftermath"
${FIND_NODE}
echo "AFTERMATH os=$(uname -s)"
echo "AFTERMATH arch=$(uname -m)"
echo "AFTERMATH node=$NODE"
[ -n "$NODE" ] && echo "AFTERMATH nodeVersion=$("$NODE" --version)"
for d in "$R"/server/*/; do [ -f "$d/dist/cli.js" ] && echo "AFTERMATH installed=$(basename "$d")"; done
if [ -f "$R/run/pid" ] && kill -0 "$(cat "$R/run/pid")" 2>/dev/null; then echo "AFTERMATH running=$(cat "$R/run/version" 2>/dev/null)"; fi
exit 0
`;

export type InstallSource = { readonly kind: "url"; readonly url: string; readonly sha256: string } | { readonly kind: "uploaded"; readonly sha256: string };

/** Where an uploaded tarball is put before `installScript` checks and unpacks it. */
export const uploadPath = (version: string): string => `.aftermath/tmp/server-${version}.tar.gz`;
/** The command that receives the tarball on stdin (run with `ssh … -- alias <command>`). */
export const uploadCommand = (version: string): string => {
  if (!SAFE_VERSION.test(version)) throw new Error("unsafe version");
  return `umask 077 && mkdir -p "$HOME/.aftermath/tmp" && cat > "$HOME/${uploadPath(version)}"`;
};

/** Step 2: installs the pinned version (downloaded there, or uploaded), its SHA-256 checked. */
export const installScript = (version: string, source: InstallSource): string => {
  if (!SAFE_VERSION.test(version) || !SAFE_SHA.test(source.sha256)) throw new Error("unsafe version or checksum");
  if (source.kind === "url" && !SAFE_URL.test(source.url)) throw new Error("unsafe url");
  return `set -eu
R="$HOME/.aftermath"
V=${q(version)}
SHA=${q(source.sha256)}
fail() { echo "$*" >&2; exit ${BOOTSTRAP_EXIT.install}; }
[ -f "$R/server/$V/dist/cli.js" ] && { echo "AFTERMATH installed=$V"; exit 0; }
umask 022
mkdir -p "$R/server" "$R/tmp"
chmod 700 "$R"
T="$R/tmp/server-$V.tar.gz"
${
  source.kind === "url"
    ? `URL=${q(source.url)}
if command -v curl >/dev/null 2>&1; then curl -fsSL "$URL" -o "$T" || fail "the download failed ($URL)";
elif command -v wget >/dev/null 2>&1; then wget -qO "$T" "$URL" || fail "the download failed ($URL)";
else fail "curl or wget is needed to download the server"; fi`
    : `[ -f "$T" ] || fail "the uploaded server is missing"`
}
if command -v sha256sum >/dev/null 2>&1; then GOT="$(sha256sum "$T" | cut -d' ' -f1)";
elif command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$T" | cut -d' ' -f1)";
else fail "sha256sum or shasum is needed"; fi
[ "$GOT" = "$SHA" ] || { rm -f "$T"; fail "the server's SHA-256 does not match"; }
rm -rf "$R/server/$V.partial"
mkdir -p "$R/server/$V.partial"
tar -xzf "$T" -C "$R/server/$V.partial" || fail "the server could not be unpacked"
[ -f "$R/server/$V.partial/dist/cli.js" ] || fail "the release holds no dist/cli.js"
rm -rf "$R/server/$V"
mv "$R/server/$V.partial" "$R/server/$V"
rm -f "$T"
echo "AFTERMATH installed=$V"
`;
};

// ---------------------------------------------------------------- AFT-647: kept running by the remote

/** The systemd user unit and the launchd agent the server runs as there (not `aftermath service`'s own). */
export const REMOTE_UNIT = "aftermath-ssh";
export const REMOTE_LABEL = "ai.aftermath.ssh-server";

/** How the remote server is kept running, as the start step said. */
export interface RunsAs {
  /** `service`: restarted on a crash and on reboot; `until-restart`: gone when the remote restarts. */
  readonly mode: "service" | "until-restart";
  readonly manager: "systemd" | "launchd" | "none";
  /** Why it is not a service (or what to know about it); "" when nothing. */
  readonly note: string;
}

/** Shell-safe one-line text of a command's error output. */
const ONE_LINE = `oneline() { tr '\\n' ' ' | sed 's/[[:space:]]*$//' | cut -c1-200; }`;

/**
 * Sets SUP (systemd | launchd | none), MODE (service | until-restart) and NOTE from what the remote
 * has: a systemd user session (`systemctl --user` answers) with linger for a user unit that outlives
 * logout and reboot; launchd on macOS; else neither (a container, no user bus): detached, as before.
 */
const CHOOSE = `${ONE_LINE}
SUP=none; MODE=until-restart; NOTE=""
if command -v systemctl >/dev/null 2>&1 && E="$(systemctl --user show-environment 2>&1 >/dev/null)"; then
  SUP=systemd; MODE=service
  if ! L="$(loginctl enable-linger "$(id -un 2>/dev/null || echo "\${USER:-}")" 2>&1)"; then
    # Without linger the user manager, and every unit in it, stops when the last session ends: here,
    # this Mac's SSH tunnel. Detached survives an SSH drop; a unit would not (review AFT-647).
    SUP=none; MODE=until-restart; NOTE="linger refused, so it runs detached: it survives an SSH drop but not a restart of the remote ($(printf '%s' "$L" | oneline))"
  fi
elif [ "$(uname -s)" = Darwin ] && command -v launchctl >/dev/null 2>&1; then
  SUP=launchd; MODE=service; NOTE="after a reboot it starts again once you log in there"
elif command -v systemctl >/dev/null 2>&1; then
  NOTE="no systemd user session ($(printf '%s' "$E" | oneline))"
else
  NOTE="no systemd or launchd there"
fi
`;

/** Tests: the choice alone, printed as the start step prints it. */
export const supervisorChoiceScript = (): string => `set -u
${CHOOSE}
echo "AFTERMATH runsAs=$MODE"; echo "AFTERMATH runsAsManager=$SUP"; echo "AFTERMATH runsAsNote=$NOTE"
`;

/** How it runs, from what the start step printed; undefined when it said nothing (an older script). */
export const runsAsOf = (stdout: string): RunsAs | undefined => {
  const v = scriptValues(stdout);
  const mode = v.get("runsAs")?.[0];
  const manager = v.get("runsAsManager")?.[0];
  if ((mode !== "service" && mode !== "until-restart") || (manager !== "systemd" && manager !== "launchd" && manager !== "none")) return undefined;
  return { mode, manager, note: v.get("runsAsNote")?.[0] ?? "" };
};

/** `serve` as the remote runs it: the `~/.aftermath` layout, bound to loopback (shell variables, expanded there). */
const SERVE_LAUNCH = { node: "$NODE", cli: "$CLI" } as const;
const SERVE_OPTS = {
  description: "Aftermath server (SSH host)",
  args: ["serve", "--data-dir", "$R/data", "--port", "$HP", "--direct-port", "$DP", "--public", "127.0.0.1:$DP"],
  env: { AFTERMATH_DIRECT_HOST: "127.0.0.1" },
  restart: "always",
  label: REMOTE_LABEL,
} as const;

/** The pid of the service's process now, by the manager that last started it (`run/supervisor`). */
const SERVICE_FNS = `UNIT_FILE="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${REMOTE_UNIT}.service"
PLIST="$HOME/Library/LaunchAgents/${REMOTE_LABEL}.plist"
UID_="$(id -u)"
ld_target() { for d in "gui/$UID_" "user/$UID_"; do launchctl print "$d/${REMOTE_LABEL}" >/dev/null 2>&1 && { echo "$d/${REMOTE_LABEL}"; return 0; }; done; return 1; }
svc_pid() {
  case "$(cat "$R/run/supervisor" 2>/dev/null || echo none)" in
    systemd) systemctl --user show -p MainPID --value ${REMOTE_UNIT} 2>/dev/null || true ;;
    launchd) T="$(ld_target)" && launchctl print "$T" 2>/dev/null | sed -n 's/^[[:space:]]*pid = \\([0-9][0-9]*\\).*/\\1/p' | head -n 1 ;;
    *) cat "$R/run/pid" 2>/dev/null || true ;;
  esac
}
alive() { P="$(svc_pid || true)"; [ -n "$P" ] && [ "$P" != 0 ] && kill -0 "$P" 2>/dev/null; }
stop_all() {
  if command -v systemctl >/dev/null 2>&1 && [ -f "$UNIT_FILE" ]; then systemctl --user disable --now ${REMOTE_UNIT} >/dev/null 2>&1 || true; fi
  if command -v launchctl >/dev/null 2>&1 && [ -f "$PLIST" ]; then for d in "gui/$UID_" "user/$UID_"; do launchctl bootout "$d/${REMOTE_LABEL}" >/dev/null 2>&1 || true; done; fi
  P="$(cat "$R/run/pid" 2>/dev/null || true)"
  if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then kill "$P" 2>/dev/null || true; sleep 1; fi
}
`;

/**
 * Step 3: starts the server (unless this version already runs), waits until it answers and prints its
 * pair offer (`aftermath pair --json`) between markers, and the loopback port of its endpoint.
 *
 * AFT-647: it runs as a systemd user unit (with linger; Restart=always) or a launchd agent when the
 * remote has one, so it outlives this Mac, an SSH drop, a logout and a reboot; else detached, as
 * before. A new version rewrites the unit's ExecStart and restarts it; the data dir stays.
 */
export const startScript = (version: string): string => {
  if (!SAFE_VERSION.test(version)) throw new Error("unsafe version");
  return `set -eu
R="$HOME/.aftermath"
V=${q(version)}
fail() { echo "$*" >&2; [ -f "$R/run/server.log" ] && tail -n 15 "$R/run/server.log" >&2; exit ${BOOTSTRAP_EXIT.start}; }
${FIND_NODE}
[ -n "$NODE" ] || fail "Node 22 or later is needed"
CLI="$R/server/$V/dist/cli.js"
[ -f "$CLI" ] || fail "version $V is not installed"
mkdir -p "$R/run" "$R/data"
chmod 700 "$R" "$R/run" "$R/data"
${SERVICE_FNS}
# A server started before AFT-647 (no run/supervisor) is moved once under the chosen supervisor.
if ! alive || [ "$(cat "$R/run/version" 2>/dev/null || true)" != "$V" ] || [ ! -f "$R/run/supervisor" ]; then
  stop_all
  ${CHOOSE.split("\n").join("\n  ")}
  free() { "$NODE" -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})'; }
  HP="$(free)"; DP="$(free)"
  echo "$HP" > "$R/run/http-port"; echo "$DP" > "$R/run/direct-port"; echo "$V" > "$R/run/version"
  ln -sfn "$V" "$R/server/current"
  : > "$R/run/server.log"
  if [ "$SUP" = systemd ]; then
    mkdir -p "$(dirname "$UNIT_FILE")"
    cat > "$UNIT_FILE" <<AFTERMATH_UNIT
${systemdUnit(SERVE_LAUNCH, "user", undefined, { ...SERVE_OPTS, output: "append:$R/run/server.log" })}AFTERMATH_UNIT
    if ! O="$( { systemctl --user daemon-reload && systemctl --user enable ${REMOTE_UNIT} && systemctl --user restart ${REMOTE_UNIT}; } 2>&1)"; then
      rm -f "$UNIT_FILE"; SUP=none; MODE=until-restart; NOTE="systemd refused the unit: $(printf '%s' "$O" | oneline)"
    fi
  elif [ "$SUP" = launchd ]; then
    mkdir -p "$(dirname "$PLIST")"
    cat > "$PLIST" <<AFTERMATH_UNIT
${launchdPlist(SERVE_LAUNCH, "$R/run/server.log", SERVE_OPTS)}AFTERMATH_UNIT
    if ! O="$(launchctl bootstrap "gui/$UID_" "$PLIST" 2>&1)" && ! O="$(launchctl bootstrap "user/$UID_" "$PLIST" 2>&1)"; then
      rm -f "$PLIST"; SUP=none; MODE=until-restart; NOTE="launchd refused the agent: $(printf '%s' "$O" | oneline)"
    fi
  fi
  echo "$SUP" > "$R/run/supervisor"
  printf '%s\\n%s\\n' "$MODE" "$NOTE" > "$R/run/runs-as"
  if [ "$SUP" = none ]; then
    # Outlives this SSH session: hangups ignored, no terminal, stdio to the log (nohup needs a tty on some systems).
    ( trap '' HUP; AFTERMATH_DIRECT_HOST=127.0.0.1 exec "$NODE" "$CLI" serve --data-dir "$R/data" --port "$HP" --direct-port "$DP" --public "127.0.0.1:$DP" ) \\
      > "$R/run/server.log" 2>&1 < /dev/null &
    echo $! > "$R/run/pid"
  fi
fi
i=0
while [ $i -lt 10 ] && ! alive; do i=$((i + 1)); sleep 1; done
P="$(svc_pid || true)"; if [ -n "$P" ] && [ "$P" != 0 ]; then echo "$P" > "$R/run/pid"; fi
echo "AFTERMATH runsAs=$(sed -n 1p "$R/run/runs-as" 2>/dev/null || echo until-restart)"
echo "AFTERMATH runsAsManager=$(cat "$R/run/supervisor" 2>/dev/null || echo none)"
echo "AFTERMATH runsAsNote=$(sed -n 2p "$R/run/runs-as" 2>/dev/null || true)"
HP="$(cat "$R/run/http-port")"; DP="$(cat "$R/run/direct-port")"
i=0
while [ $i -lt 60 ]; do
  if OUT="$("$NODE" "$CLI" pair --json --no-qr --data-dir "$R/data" --port "$HP" 2>/dev/null)"; then
    case "$OUT" in
      *'"offer"'*|*'"claimed"'*) echo "AFTERMATH directPort=$DP"; echo "AFTERMATH-PAIR-BEGIN"; echo "$OUT"; echo "AFTERMATH-PAIR-END"; exit 0 ;;
    esac
  fi
  alive || fail "the server exited"
  i=$((i + 1)); sleep 1
done
fail "the server did not answer within 60 s"
`;
};

/** AFT-647: Remove with "stop it there": the unit or agent and the process go; the data stays. */
export const stopScript = (): string => `set -u
R="$HOME/.aftermath"
${SERVICE_FNS}
stop_all
rm -f "$UNIT_FILE" "$PLIST" "$R/run/pid" "$R/run/supervisor" "$R/run/runs-as" "$R/run/version"
command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 || true
echo "AFTERMATH stopped=1"
exit 0
`;

/** The `AFTERMATH key=value` lines a script printed (a key printed twice keeps every value). */
export const scriptValues = (stdout: string): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^AFTERMATH ([a-zA-Z]+)=(.*)$/.exec(line.trim());
    if (m === null) continue;
    out.set(m[1]!, [...(out.get(m[1]!) ?? []), m[2]!]);
  }
  return out;
};

/** The pair offer between the markers, parsed; undefined when absent or not JSON. */
export const pairOfferOf = (stdout: string): { readonly state: string; readonly link?: string } | undefined => {
  const m = /AFTERMATH-PAIR-BEGIN\r?\n([\s\S]*?)\r?\nAFTERMATH-PAIR-END/.exec(stdout);
  if (m === null) return undefined;
  try {
    const v = JSON.parse(m[1]!) as unknown;
    return typeof v === "object" && v !== null && typeof (v as { state?: unknown }).state === "string" ? (v as { state: string; link?: string }) : undefined;
  } catch {
    return undefined;
  }
};

/** `uname -s`/`-m` as a release platform (`linux-x64`, `darwin-arm64`), or undefined when there is none. */
export const platformOf = (os: string, arch: string): string | undefined => {
  const o = os === "Linux" ? "linux" : os === "Darwin" ? "darwin" : undefined;
  const a = arch === "x86_64" || arch === "amd64" ? "x64" : arch === "aarch64" || arch === "arm64" ? "arm64" : undefined;
  return o === undefined || a === undefined ? undefined : `${o}-${a}`;
};
