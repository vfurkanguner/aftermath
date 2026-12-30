import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/*
 * The `aftermath` command: a small script the app keeps in its data folder. It only passes the
 * words typed on to the running app (`terminal.ts`) and prints the answer, so it needs nothing
 * installed; `aftermath connect` links it into a folder the terminal already looks in.
 */

const COMMAND_PATH = join("bin", "aftermath");
/** Where the endpoint is, for the script. */
export const PORT_FILE = "outside-agents-port";
const TOKEN_FILE = "outside-agents-token";

const LINK_DIRS = [".local/bin", "/opt/homebrew/bin", "/usr/local/bin"] as const;
const quoted = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Every answer's first line says how to go on: `ok`, `error`, `sign-in` (its sign-in is needed),
 * or `wait ID` (ask again for that thread). The sign-in is read from a file, never an argument.
 */
export const commandScript = (dataDir: string): string => `#!/bin/sh
# Made by Aftermath: passes what you type on to the running app.
dir=${quoted(dataDir)}
token="$dir/${TOKEN_FILE}"
say() { printf '%s\\n' "$1" >&2; }
fail() { say "aftermath: $1"; exit 1; }
closed="Aftermath is not open to other agents. Turn it on in Settings › Outside agents."
port=$(cat "$dir/${PORT_FILE}" 2>/dev/null) || fail "$closed"
ask() {
  where=$1; shift
  if [ -f "$token" ]; then set -- -H "@$token" "$@"; fi
  answer=$(curl -s --noproxy '*' --max-time 120 -X POST --data-urlencode "cwd=$PWD" "$@" "http://127.0.0.1:$port/command$where") || fail "$closed"
  first=$(printf '%s\\n' "$answer" | head -n 1)
  rest=$(printf '%s\\n' "$answer" | tail -n +2)
}
sign_in() {
  ask /sign-in
  [ "$first" = ok ] || fail "$rest"
  id=$rest
  say "Allow it in Aftermath to go on."
  while :; do
    ask /sign-in --data-urlencode "id=$id"
    case $first in
      ok) rm -f "$token"; (umask 077; printf 'Authorization: Bearer %s\\n' "$rest" > "$token"); return ;;
      wait) sleep 1 ;;
      *) fail "$rest" ;;
    esac
  done
}
if [ "$1" = connect ]; then
  sign_in
  for d in "$HOME/${LINK_DIRS[0]}" ${LINK_DIRS.slice(1).join(" ")}; do
    case ":$PATH:" in *":$d:"*) ;; *) continue ;; esac
    if [ -w "$d" ] && [ ! -e "$d/aftermath" ] && [ ! -L "$d/aftermath" ]; then
      ln -s "$dir/${COMMAND_PATH}" "$d/aftermath" && echo "Connected. From now on you can type: aftermath" && exit 0
    fi
  done
  echo "Connected."
  exit 0
fi
n=$#
while [ "$n" -gt 0 ]; do
  word=$1; shift
  set -- "$@" --data-urlencode "arg=$word"
  n=$((n - 1))
done
told=
while :; do
  ask "" "$@"
  case $first in
    ok) printf '%s\\n' "$rest"; exit 0 ;;
    sign-in) sign_in ;;
    "wait "*)
      if [ -n "$rest" ] && [ "$rest" != "$told" ]; then say "$rest"; told=$rest; fi
      set -- --data-urlencode "arg=thread" --data-urlencode "arg=wait" --data-urlencode "arg=\${first#wait }"
      sleep 1 ;;
    error) fail "$rest" ;;
    *) fail "$closed" ;;
  esac
done
`;

/** Writes it when it is not there as it should be; in one step, as a terminal may be starting it. */
export const installCommand = (dataDir: string): void => {
  const at = join(dataDir, COMMAND_PATH);
  const script = commandScript(dataDir);
  try {
    if (readFileSync(at, "utf8") === script) return;
  } catch {
    // Not there yet.
  }
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(`${at}.new`, script, { mode: 0o755 });
  renameSync(`${at}.new`, at);
};

const real = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/** How it is typed in a terminal here; null when it could not be put there. */
export const typedCommand = (dataDir: string, home: string): string | null => {
  const path = join(dataDir, COMMAND_PATH);
  const own = real(path);
  if (own === undefined) return null;
  if (LINK_DIRS.some((d) => real(join(d.startsWith("/") ? d : join(home, d), "aftermath")) === own)) return "aftermath";
  const short = path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  return /^[\w./~-]+$/.test(short) ? short : quoted(path);
};
