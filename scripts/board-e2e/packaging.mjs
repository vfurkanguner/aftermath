// The packaging externals check in the board's test turn (scripts/board-e2e.mjs): a card that
// touches a package.json, the lockfile, a Vite config or the externals checks themselves gets
// `node scripts/check-packaging-externals.mjs` after the build, and its outcome is one result of
// the report: a failure fails the card like a failed test (exit 1), never as "could not run".
// Pure but for `runPackagingCheck`.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

export const PACKAGING_CHECK_SCRIPT = "scripts/check-packaging-externals.mjs";
export const PACKAGING_CHECK_TITLE = "packaging externals check";
/** How much of the check's output a failure carries into the report. */
const TAIL_LINES = 40;

const TRIGGERS = [
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)vite\.config\.[cm]?[jt]s$/,
  /^scripts\/check-externals\.mjs$/,
  /^scripts\/check-packaging-externals\.mjs$/,
];

/** The changed paths (worktree-relative, `/`-separated) that call for the check, sorted. */
export const packagingTriggers = (paths) => paths.filter((p) => TRIGGERS.some((re) => re.test(p))).sort();

/** One `report-1` result for the check's outcome; `exit` null: it could not start. */
export const packagingResult = ({ exit, output }) => {
  const passed = exit === 0;
  const tail = String(output ?? "").trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  return {
    titlePath: [PACKAGING_CHECK_TITLE],
    file: PACKAGING_CHECK_SCRIPT,
    // A check, not a test: never re-run at main's head (report.mjs `failedTests`).
    check: true,
    status: passed ? "passed" : "failed",
    attempts: [passed ? {} : { error: { message: `${PACKAGING_CHECK_SCRIPT} exited ${exit ?? "without starting"}\n\n${tail}` } }],
  };
};

/** Runs the check (`--no-build` when the caller just built); its output is echoed and returned. */
export const runPackagingCheck = ({ root, built }) => {
  const r = spawnSync(process.execPath, [join(root, PACKAGING_CHECK_SCRIPT), ...(built ? ["--no-build"] : [])], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  process.stdout.write(output);
  return { exit: r.error === undefined ? r.status : null, output: r.error === undefined ? output : String(r.error) };
};
