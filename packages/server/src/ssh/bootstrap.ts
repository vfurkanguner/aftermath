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

/**
 * Step 3: starts the server (unless this version already runs), waits until it answers and prints its
 * pair offer (`aftermath pair --json`) between markers, and the loopback port of its endpoint.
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
alive() { [ -f "$R/run/pid" ] && kill -0 "$(cat "$R/run/pid")" 2>/dev/null; }
if ! alive || [ "$(cat "$R/run/version" 2>/dev/null || true)" != "$V" ]; then
  if alive; then kill "$(cat "$R/run/pid")" 2>/dev/null || true; sleep 1; fi
  free() { "$NODE" -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})'; }
  HP="$(free)"; DP="$(free)"
  echo "$HP" > "$R/run/http-port"; echo "$DP" > "$R/run/direct-port"; echo "$V" > "$R/run/version"
  ln -sfn "$V" "$R/server/current"
  # Outlives this SSH session: hangups ignored, no terminal, stdio to the log (nohup needs a tty on some systems).
  ( trap '' HUP; AFTERMATH_DIRECT_HOST=127.0.0.1 exec "$NODE" "$CLI" serve --data-dir "$R/data" --port "$HP" --direct-port "$DP" --public "127.0.0.1:$DP" ) \\
    > "$R/run/server.log" 2>&1 < /dev/null &
  echo $! > "$R/run/pid"
fi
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
