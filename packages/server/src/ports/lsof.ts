import type { ListeningPort, PortWorkspace } from "@aftermath/contracts";

/*
 * The status bar's Ports (2026-12-15), the pure half: parsing `lsof -F` output and putting each
 * port in the workspace folder its process works in. `ports-service.ts` runs lsof.
 */

/** One `lsof -nP -iTCP -sTCP:LISTEN -F pcn` socket, before the cwd and the workspace are known. */
export interface LsofListen {
  readonly pid: number;
  readonly process: string;
  readonly address: string;
  readonly port: number;
}

const C_ESCAPES: Readonly<Record<string, string>> = { "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * lsof's printable form of a name: `\\` for a backslash, `\b \f \n \r \t`, `\xNN` for any other
 * byte it will not print (a UTF-8 name's bytes each come as one), and `^X` for a control byte.
 * Undone back to the real string; a sequence it does not know is kept as it is.
 */
export const unescapeLsof = (s: string): string => {
  if (!s.includes("\\") && !s.includes("^")) return s;
  const bytes: number[] = [];
  const text = (t: string): void => {
    for (const b of Buffer.from(t, "utf8")) bytes.push(b);
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === "\\" && i + 1 < s.length) {
      const next = s[i + 1] as string;
      const hex = /^x([0-9a-fA-F]{2})/.exec(s.slice(i + 1, i + 4));
      if (hex !== null) {
        bytes.push(Number.parseInt(hex[1] as string, 16));
        i += 4;
        continue;
      }
      const c = C_ESCAPES[next];
      if (c !== undefined) {
        text(c);
        i += 2;
        continue;
      }
    }
    if (ch === "^" && i + 1 < s.length) {
      const code = (s[i + 1] as string).charCodeAt(0);
      // `^@` … `^_` are bytes 0 … 31, `^?` is DEL.
      if (code >= 0x40 && code <= 0x5f) {
        bytes.push(code - 0x40);
        i += 2;
        continue;
      }
      if (code === 0x3f) {
        bytes.push(0x7f);
        i += 2;
        continue;
      }
    }
    text(ch);
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
};

/** `127.0.0.1:3000`, `[::1]:4799`, `*:8080` → the port; `null` when it ends in no port. */
export const portOf = (address: string): number | null => {
  const m = /:(\d{1,5})$/.exec(address);
  if (m === null) return null;
  const n = Number(m[1]);
  return n > 0 && n <= 65_535 ? n : null;
};

/**
 * `lsof -F pcn` output: a `p<pid>` line opens a process, `c<command>` names it, then each file's
 * `f<fd>` and `n<name>` lines. Every `n` with a port is one listening socket; the same pid and
 * address twice (lsof lists a socket per descriptor) counts once.
 */
export const parseLsofListen = (out: string): LsofListen[] => {
  const result: LsofListen[] = [];
  const seen = new Set<string>();
  let pid: number | null = null;
  let process = "";
  for (const line of out.split("\n")) {
    if (line.length < 2) continue;
    const field = line[0];
    const value = line.slice(1).replace(/\r$/, "");
    if (field === "p") {
      const n = Number(value);
      pid = Number.isInteger(n) && n > 0 ? n : null;
      process = "";
    } else if (field === "c") {
      process = unescapeLsof(value);
    } else if (field === "n" && pid !== null) {
      // A listening socket's name is its local address only (no `->` peer).
      const address = unescapeLsof(value).split("->")[0] as string;
      const port = portOf(address);
      if (port === null) continue;
      const key = `${pid}\n${address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ pid, process, address, port });
    }
  }
  return result;
};

/** `lsof -a -d cwd -p <pids> -F pn` output → each pid's working directory. */
export const parseLsofCwd = (out: string): Map<number, string> => {
  const cwd = new Map<number, string>();
  let pid: number | null = null;
  for (const line of out.split("\n")) {
    if (line.length < 2) continue;
    const value = line.slice(1).replace(/\r$/, "");
    if (line[0] === "p") {
      const n = Number(value);
      pid = Number.isInteger(n) && n > 0 ? n : null;
    } else if (line[0] === "n" && pid !== null && !cwd.has(pid)) {
      cwd.set(pid, unescapeLsof(value));
    }
  }
  return cwd;
};

/** A folder ports can belong to; `paths` holds its path and, when it differs, its real path. */
export interface WorkspaceRoot {
  readonly workspace: PortWorkspace;
  readonly paths: ReadonlyArray<string>;
}

const trimSlash = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/** `dir` is `root` or inside it (whole path segments: `/a/bc` is not inside `/a/b`). */
export const within = (dir: string, root: string): boolean => {
  const d = trimSlash(dir);
  const r = trimSlash(root);
  return d === r || d.startsWith(r === "/" ? "/" : `${r}/`);
};

/**
 * The workspace a working directory is in: the deepest root that holds it, so a card's worktree
 * (AFT-584: in `<dataDir>-worktrees/<project key>/`, or still inside its project's `.aftermath/worktrees`) wins over the project. `null`: external.
 */
export const attribute = (cwd: string | null, roots: ReadonlyArray<WorkspaceRoot>): PortWorkspace | null => {
  if (cwd === null) return null;
  let best: { workspace: PortWorkspace; depth: number } | null = null;
  for (const r of roots) {
    for (const p of r.paths) {
      if (!within(cwd, p)) continue;
      const depth = trimSlash(p).length;
      if (best === null || depth > best.depth) best = { workspace: r.workspace, depth };
    }
  }
  return best?.workspace ?? null;
};

/** The listening sockets with their cwd and workspace, sorted by port, then address. */
export const toPorts = (
  listens: ReadonlyArray<LsofListen>,
  cwds: ReadonlyMap<number, string>,
  roots: ReadonlyArray<WorkspaceRoot>,
): ListeningPort[] =>
  listens
    .map((l) => {
      const cwd = cwds.get(l.pid) ?? null;
      return { port: l.port, address: l.address, pid: l.pid, process: l.process, cwd, workspace: attribute(cwd, roots) };
    })
    .sort((a, b) => a.port - b.port || a.address.localeCompare(b.address) || a.pid - b.pid);
