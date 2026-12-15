// The e2e run rewrites (and first wipes) e2e/artifacts: its tracked JSON reports, and the screenshots,
// which are run output (git-ignored, never committed; the board copies the ones it shows first).
// This puts the tree back as it was before the run (its tracked files, with any uncommitted
// change to them), in a way a kill at any instant cannot lose:
//
// - The state (a marker naming what to restore, and a copy of the tree when the card had changed
//   it) lives in the worktree's own git dir (`git rev-parse --git-path board-e2e`): nothing the run,
//   `git clean` or the board deletes ever touches it.
// - A restore builds the whole tree in a staging dir beside it (the recorded commit's tree via
//   `git archive`, or the copy), then swaps it in with two renames. Killed while staging: the live
//   tree is untouched. Killed between the renames: the tree is missing, and the marker says so.
// - The marker is removed only once the swapped-in tree is checked (the commit's tree: `git diff`
//   against it and no untracked files; the copy: same file list). Until then every next run
//   repairs first, before it guards anything.
//
// The marker is written atomically (temp file and rename), after the copy is complete.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

const MARKER = "running.json";
const SNAPSHOT = "artifacts";

/**
 * @param {object} o
 * @param {string} o.root the worktree root
 * @param {string} [o.artifacts] the tree, relative to `root`
 * @param {string} [o.stateDir] where the marker and the copy live (default: the worktree's git dir)
 * @param {(step: string) => void} [o.faultAt] tests only: called at each step (`staged`, `moved-old`, `swapped`)
 */
export function artifactGuard({ root, artifacts = "e2e/artifacts", stateDir, faultAt = () => {} }) {
  const git = (args, opts = {}) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  const gitOut = (args) => {
    const r = git(args);
    return r.status === 0 ? r.stdout : null;
  };
  const state = stateDir ?? resolveGitPath(root, "board-e2e");
  const live = join(root, artifacts);
  const marker = join(state, MARKER);
  const snapshot = join(state, SNAPSHOT);
  // Beside the live tree (one filesystem: the swap is two renames). Git-ignored names.
  const staging = join(dirname(live), ".board-e2e-staging");
  const old = join(dirname(live), ".board-e2e-old");

  const readMarker = () => {
    try {
      return JSON.parse(readFileSync(marker, "utf8"));
    } catch {
      return null;
    }
  };

  /** The tree to restore, built in `staging/tree`; its path. Throws when it cannot be built. */
  const stage = (m) => {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const tree = join(staging, "tree");
    if (m.snapshot) {
      if (!existsSync(snapshot)) throw new Error("the pre-run copy of e2e/artifacts is missing");
      cpSync(snapshot, tree, { recursive: true, verbatimSymlinks: true });
      return tree;
    }
    mkdirSync(tree);
    const listed = gitOut(["ls-tree", "-r", "--name-only", m.head, "--", artifacts]);
    if (listed === null) throw new Error(`git ls-tree ${m.head} failed`);
    if (listed.trim() === "") return tree;
    // `git archive <commit> <path>` | tar: the committed files only, under tree/<artifacts>.
    const archive = spawnSync(
      "sh",
      [
        "-c",
        `git archive --format=tar "$1" -- "$2" | tar -x -C "$3"`,
        "sh",
        m.head,
        artifacts,
        tree,
      ],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr.trim()}`);
    const inner = join(tree, artifacts);
    renameSync(inner, join(staging, "flat"));
    rmSync(tree, { recursive: true, force: true });
    renameSync(join(staging, "flat"), tree);
    return tree;
  };

  /** Whether the live tree is what the marker recorded. */
  const verify = (m) => {
    if (!existsSync(live)) return false;
    if (m.snapshot) return sameFiles(snapshot, live);
    const diff = git(["diff", "--quiet", m.head, "--", artifacts]);
    const untracked = gitOut(["ls-files", "--others", "--exclude-standard", "--", artifacts]);
    return diff.status === 0 && untracked !== null && untracked.trim() === "";
  };

  return {
    stateDir: state,

    /** Whether an earlier run left a restore to finish. */
    pending: () => existsSync(marker),

    /**
     * Before the run: record what to restore (the commit, and a copy when the tree differs from it).
     * Returns whether the tree had uncommitted changes.
     */
    guard() {
      mkdirSync(state, { recursive: true });
      rmSync(snapshot, { recursive: true, force: true });
      const head = gitOut(["rev-parse", "HEAD"])?.trim();
      if (head === undefined || head === "") throw new Error("no HEAD commit");
      const dirty =
        (
          gitOut(["status", "--porcelain", "--untracked-files=all", "--", artifacts]) ?? ""
        ).trim() !== "";
      if (dirty && existsSync(live))
        cpSync(live, snapshot, { recursive: true, verbatimSymlinks: true });
      const tmp = `${marker}.tmp`;
      writeFileSync(
        tmp,
        `${JSON.stringify({ pid: process.pid, head, snapshot: dirty, at: new Date().toISOString() })}\n`,
      );
      renameSync(tmp, marker);
      return dirty;
    },

    /**
     * Puts the tree back as recorded, atomically. `keepMarker`: leave the marker even after a
     * verified restore (a stopped run: its children may still write after this; the next run
     * restores again first). Returns `{ ok, error? }`; on failure the marker always stays.
     */
    restore({ keepMarker = false } = {}) {
      const m = readMarker();
      if (m === null) return { ok: true };
      try {
        const tree = stage(m);
        faultAt("staged");
        rmSync(old, { recursive: true, force: true });
        if (existsSync(live)) renameSync(live, old);
        faultAt("moved-old");
        renameSync(tree, live);
        faultAt("swapped");
        rmSync(old, { recursive: true, force: true });
        rmSync(staging, { recursive: true, force: true });
        if (!verify(m))
          return { ok: false, error: "the restored e2e/artifacts do not match what was recorded" };
        if (!keepMarker) rmSync(state, { recursive: true, force: true });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

/** `git rev-parse --git-path <name>`, absolute. */
export function resolveGitPath(root, name) {
  const r = spawnSync("git", ["rev-parse", "--git-path", name], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error("not a git worktree");
  const p = r.stdout.trim();
  return isAbsolute(p) ? p : join(root, p);
}

/** Every file under `dir`, relative, sorted. */
function filesOf(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

function sameFiles(a, b) {
  const fa = filesOf(a);
  const fb = filesOf(b);
  return (
    fa.length === fb.length &&
    fa.every((f, i) => f === fb[i] && statSync(join(a, f)).size === statSync(join(b, f)).size)
  );
}
