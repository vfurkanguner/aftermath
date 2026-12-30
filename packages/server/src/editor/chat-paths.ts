import { access, constants, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { chatPathCandidate, type ChatPathInfo, EDITOR_MAX_FILE_BYTES } from "@aftermath/contracts";
import { childPath } from "../login-path.js";
import { type Checkout, resolveIn } from "./paths.js";

/*
 * Paths an agent names in a chat (inline code), for the message's Open / Show in Finder / Open in
 * Editor actions. Agent text is untrusted, so everything is decided here, on the Mac, from what is
 * on disk, and decided again when the owner clicks:
 *  - a path is absolute, `~/…` or relative to the chat's checkout; it must exist;
 *  - opening is never a way to run something: an app, script, installer or executable (by its
 *    name or its execute bit), a bundle folder, a Finder alias, or a symlink whose name or target
 *    is one, is only shown in Finder; and a click opens only the very file (inode) inspected;
 *  - the Editor is offered for a text file whose real path is inside the chat's checkout (the
 *    Editor's own `resolveIn` rules: no `.git`, no card worktrees from the project root).
 */

/**
 * Names `open` would run, install or hand to an interpreter (or that open a URL or file that could
 * be one): bundles, scripts, installers, automation, plug-ins, location files.
 */
const RUNS: ReadonlySet<string> = new Set([
  "app", "command", "tool", "sh", "bash", "zsh", "csh", "tcsh", "ksh", "fish",
  "pkg", "mpkg", "terminal", "workflow", "action", "scpt", "scptd", "applescript", "osax",
  "jar", "py", "pyw", "rb", "pl", "php",
  "prefpane", "saver", "kext", "plugin", "bundle", "appex", "xpc", "qlgenerator", "mdimporter", "service",
  "widget", "wdgt", "shortcut", "mobileconfig", "configprofile",
  "fileloc", "inetloc", "webloc", "url",
  // Location files that connect to a server, and disk images that mount (and may autorun a window).
  "afploc", "ftploc", "smbloc", "nfsloc", "vncloc", "atloc",
  // What a Linux or a Windows desktop would install or start.
  "desktop", "appimage", "run", "deb", "rpm", "flatpak", "flatpakref", "snap",
  "exe", "msi", "msix", "bat", "cmd", "com", "scr", "ps1", "vbs", "vbe", "wsf", "hta", "reg", "lnk",
  "dmg", "sparseimage", "sparsebundle", "iso", "cdr",
  // Pages the default browser would load from file:// and run the scripts of.
  "html", "htm", "xhtml", "shtml", "svg", "svgz", "webarchive", "mht", "mhtml",
]);

const ANY_EXECUTE = 0o111;
/** Bytes read to tell a text file from a binary one (a NUL in them: binary). */
const SNIFF_BYTES = 8_192;

const extOf = (path: string): string => {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** Whether opening `path` (as named, or its target) could run something. */
export const runsByName = (path: string): boolean => RUNS.has(extOf(path.replace(/\/+$/, "")));

export interface PathScopeDirs {
  /** The chat's checkout (a worktree, or the project root): relative paths are read from it. */
  readonly cwd: string;
  /** The checkout's real root, and whether `.aftermath/` is out of bounds (the project root). */
  readonly checkout: Checkout | null;
  /** The owner's home, for `~`. */
  readonly home?: string;
}

/** What a chat path is, on disk. */
export interface PathFacts {
  readonly kind: "file" | "dir";
  /** The path as asked, made absolute (`~` and the checkout applied, not symlinks). */
  readonly abs: string;
  /** Its real path (symlinks followed). */
  readonly real: string;
  readonly openable: boolean;
  readonly editorPath: string | null;
  /** The real path's device and inode when inspected: a click opens it only if they still match. */
  readonly dev: number;
  readonly ino: number;
}

/** `text` made absolute, or null when it is not a chat path. */
export const absoluteOf = (text: string, dirs: PathScopeDirs): string | null => {
  const candidate = chatPathCandidate(text);
  if (candidate === null) return null;
  const home = dirs.home ?? homedir();
  if (candidate === "~") return home;
  if (candidate.startsWith("~/")) return resolve(home, candidate.slice(2));
  return isAbsolute(candidate) ? resolve(candidate) : resolve(dirs.cwd, candidate);
};

const isText = async (path: string): Promise<boolean> => {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, SNIFF_BYTES, 0);
    return !buf.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
};

/**
 * A Finder alias (bookmark data) starts `book\0\0\0\0mark`: `open` follows it to its target, which
 * may be an app, whatever the alias file is named.
 */
const ALIAS_MAGIC = Buffer.from("book\0\0\0\0mark", "latin1");

const isAlias = async (path: string): Promise<boolean> => {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(ALIAS_MAGIC.length);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return bytesRead === buf.length && buf.equals(ALIAS_MAGIC);
  } finally {
    await handle.close();
  }
};

/**
 * A folder LaunchServices may treat as a package (an app or plug-in bundle, even with no `.app`
 * name and only the Finder bundle bit): it holds `Contents/Info.plist`.
 */
const isBundle = async (dir: string): Promise<boolean> =>
  stat(join(dir, "Contents", "Info.plist")).then(
    (st) => st.isFile(),
    () => false,
  );

/** The checkout-relative path the Editor may open `real` at, or null. */
const editorPathOf = async (real: string, size: number, checkout: Checkout | null): Promise<string | null> => {
  if (checkout === null || size > EDITOR_MAX_FILE_BYTES) return null;
  const rel = relative(checkout.root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const r = resolveIn(checkout, rel.split(sep).join("/"));
  if (!r.ok || r.abs !== real) return null;
  return (await isText(real).catch(() => false)) ? r.rel : null;
};

/** What `text` names on disk, or null when it names nothing this app acts on. */
export const inspectChatPath = async (text: string, dirs: PathScopeDirs): Promise<PathFacts | null> => {
  const abs = absoluteOf(text, dirs);
  if (abs === null) return null;
  try {
    const link = await lstat(abs);
    const real = await realpath(abs);
    const st = await stat(real);
    if (!st.isFile() && !st.isDirectory()) return null;
    const kind = st.isDirectory() ? "dir" : "file";
    const executable = kind === "file" && ((st.mode & ANY_EXECUTE) !== 0 || (link.isFile() && (link.mode & ANY_EXECUTE) !== 0));
    const openable =
      !executable &&
      !runsByName(abs) &&
      !runsByName(real) &&
      !(kind === "dir" ? await isBundle(real) : await isAlias(real).catch(() => true));
    const editorPath = kind === "file" ? await editorPathOf(real, st.size, dirs.checkout) : null;
    return { kind, abs, real, openable, editorPath, dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
};

/**
 * Whether `facts.real` is still what was inspected: the same path with no symlink on the way, of
 * the same kind, on the same inode. Checked right before `open`, so a file swapped between the
 * check and the click (for an app, a symlink or another file) is never opened.
 */
export const unchangedSince = async (facts: PathFacts): Promise<boolean> => {
  try {
    if ((await realpath(facts.real)) !== facts.real) return false;
    const st = await lstat(facts.real);
    const kindNow = st.isFile() ? "file" : st.isDirectory() ? "dir" : null;
    return kindNow === facts.kind && st.dev === facts.dev && st.ino === facts.ino;
  } catch {
    return false;
  }
};

export const infoOf = (path: string, facts: PathFacts | null): ChatPathInfo =>
  facts === null
    ? { path, kind: null, openable: false, editorPath: null }
    : { path, kind: facts.kind, openable: facts.openable, editorPath: facts.editorPath };

/**
 * `open`'s arguments for a click, or null when the path is gone or (for `open`) would run
 * something. Opening uses the real path checked, so a symlink swapped since names nothing new.
 */
export const openArgsFor = (facts: PathFacts | null, how: "open" | "reveal"): string[] | null => {
  if (facts === null) return null;
  if (how === "reveal") return ["-R", facts.abs];
  return facts.openable ? [facts.real] : null;
};

/** A bare command word: no slash, nothing a shell would expand. */
const COMMAND_NAME = /^[\w.+-]+$/;

/**
 * Of `names`, those that are an executable file on `pathDirs` (the owner's login PATH), or an
 * absolute / `~/` path to one.
 */
export const knownCommands = async (
  names: ReadonlyArray<string>,
  pathDirs: ReadonlyArray<string> = childPath().split(delimiter).filter((d) => isAbsolute(d)),
  home: string = homedir(),
): Promise<string[]> => {
  const executable = async (path: string): Promise<boolean> => {
    try {
      const st = await stat(path);
      if (!st.isFile()) return false;
      await access(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  // The default macOS volume ignores case (`stat("/usr/bin/Make")` finds `make`), so a name counts
  // only when its folder lists it with exactly that spelling: capitalised prose ("Make sure…",
  // "Open the app") is never a command.
  const listings = new Map<string, Promise<ReadonlySet<string>>>();
  const listed = (dir: string, name: string): Promise<boolean> => {
    let names = listings.get(dir);
    if (names === undefined) {
      names = readdir(dir).then(
        (entries) => new Set(entries),
        () => new Set<string>(),
      );
      listings.set(dir, names);
    }
    return names.then((set) => set.has(name));
  };
  const known: string[] = [];
  for (const name of new Set(names)) {
    if (name.startsWith("/") || name.startsWith("~/")) {
      const abs = name.startsWith("~/") ? resolve(home, name.slice(2)) : resolve(name);
      if ((await listed(dirname(abs), basename(abs))) && (await executable(abs))) known.push(name);
      continue;
    }
    if (!COMMAND_NAME.test(name) || name === "." || name === "..") continue;
    for (const dir of pathDirs) {
      if ((await listed(dir, name)) && (await executable(join(dir, name)))) {
        known.push(name);
        break;
      }
    }
  }
  return known;
};
