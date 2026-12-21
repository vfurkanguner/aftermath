import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import {
  REMOTE_WS_MAX_PAYLOAD_BYTES,
  RPC_PATH,
  MERGE_CHECK_BUNDLE_MAX_BYTES,
  type ProjectPackageManager,
  type RunnerCheckResult,
  type SandboxPolicy,
  type SandboxPrefs,
  type SandboxSkips,
} from "@aftermath/contracts";
import { Effect } from "effect";
import WebSocket from "ws";
import { type CheckOutcome, checkCacheEnv, runCheck, runGroup } from "../kanban/merge-checks.js";
import { PACKAGE_MANAGER_INSTALLS } from "../kanban/merge-deps.js";
import { harnessCheckPolicy } from "../sandbox/harness-policy.js";
import type { HostLink } from "../remote/link-manager.js";

/*
 * AFT-629: a merge check on a runner machine. The project's machine keeps the merge (the merge
 * worktree, the merge commit, main and the queue); only one check's run goes to the runner, as
 * `RunMergeCheck` over the paired link: the runner checks the merged commit out of its own cache
 * of the project's history (sent as a git bundle when it lacks it), installs, runs the check in its
 * own sandbox, and answers the outcome. The queue reads that outcome exactly as a local one (the
 * same classification, hold and fail notes). A link that drops before the answer is `lost`: the
 * harness's failure, never the card's, never "main is red".
 */

// ---------------------------------------------------------------- the project's machine (client)

/** What a check on a runner came to: a check's own outcome, or the runner's failure. */
export type RemoteCheckOutcome =
  | CheckOutcome
  /** The runner's link dropped (or it never answered) before the check's outcome came back. */
  | { readonly kind: "lost"; readonly detail: string }
  /** The runner could not set the check up (git, the install, its sandbox, an older runner). */
  | { readonly kind: "unavailable"; readonly detail: string };

export interface RemoteCheckSpec {
  /** The project's key on the runner (`runnerRepoKey`). */
  readonly repoKey: string;
  /** The commit to check (the merge commit, or main's head for the red-main check). */
  readonly sha: string;
  /** The local tree checked out at `sha` (the bundle is made from it). */
  readonly treePath: string;
  readonly dir: string;
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly packageManager: ProjectPackageManager;
  readonly timeoutMs: number;
}

export type RunMergeCheckPayload = {
  readonly repoKey: string;
  readonly sha: string;
  readonly bundle: string | null;
  readonly dir: string;
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly packageManager: string;
  readonly timeoutMs: number;
};

/** One `RunMergeCheck` ask: the runner's answer, or `lost` (no answer: the link dropped, refused or timed out). */
export type CallRunner = (
  machineId: string,
  payload: RunMergeCheckPayload,
  signal?: AbortSignal,
) => Promise<
  | { readonly kind: "answer"; readonly result: RunnerCheckResult }
  | { readonly kind: "lost"; readonly detail: string }
>;

/** A git bundle of `tree`'s HEAD without the commits the runner has (`haves`), base64; null with why when it cannot be made. */
export type MakeBundle = (
  tree: string,
  haves: ReadonlyArray<string>,
) => Promise<
  { readonly ok: true; readonly base64: string } | { readonly ok: false; readonly why: string }
>;

/** The project's key on a runner: never its path or name (the runner keeps its history under it). */
export const runnerRepoKey = (projectId: string): string =>
  createHash("sha256").update(`aftermath-runner:${projectId}`).digest("hex").slice(0, 32);

/** The skips a runner reported (`skipsText`: their JSON, or ""). */
export const skipsOfText = (text: string): SandboxSkips | null => {
  if (text === "") return null;
  try {
    const v = JSON.parse(text) as { count?: unknown; tests?: unknown };
    return typeof v.count === "number" && Array.isArray(v.tests) ? (v as SandboxSkips) : null;
  } catch {
    return null;
  }
};

/** A runner's answer as the queue reads it (`missing` after a bundle was sent: the runner failed to take it). */
export const outcomeOfResult = (r: RunnerCheckResult): RemoteCheckOutcome => {
  switch (r.kind) {
    case "passed": {
      const skips = skipsOfText(r.skipsText);
      return skips === null ? { kind: "passed" } : { kind: "passed", skips };
    }
    case "failed":
      return { kind: "failed", exitCode: r.exitCode, tail: r.tail, timedOut: r.timedOut };
    case "missing":
      return { kind: "unavailable", detail: "the runner did not take the commit it was sent" };
    case "unavailable":
      return { kind: "unavailable", detail: r.detail };
  }
};

/**
 * One check on a runner: asked first without a bundle (the runner may hold the commit already);
 * when it lacks it, asked again with a bundle against the commits it holds.
 */
export const runRemoteCheck = async (
  call: CallRunner,
  makeBundle: MakeBundle,
  machineId: string,
  spec: RemoteCheckSpec,
  signal?: AbortSignal,
): Promise<RemoteCheckOutcome> => {
  const payload: RunMergeCheckPayload = {
    repoKey: spec.repoKey,
    sha: spec.sha,
    bundle: null,
    dir: spec.dir,
    command: spec.command,
    env: spec.env,
    packageManager: spec.packageManager,
    timeoutMs: spec.timeoutMs,
  };
  const first = await call(machineId, payload, signal);
  if (first.kind === "lost") return first;
  if (first.result.kind !== "missing") return outcomeOfResult(first.result);
  const bundle = await makeBundle(spec.treePath, first.result.haves);
  if (!bundle.ok)
    return {
      kind: "unavailable",
      detail: `the commit could not be sent to the runner: ${bundle.why}`,
    };
  const second = await call(machineId, { ...payload, bundle: bundle.base64 }, signal);
  return second.kind === "lost" ? second : outcomeOfResult(second.result);
};

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = 120_000,
): Promise<{ readonly ok: boolean; readonly out: string; readonly err: string }> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) =>
        resolve({ ok: error === null, out: String(stdout), err: String(stderr).trim() }),
    );
  });

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** `MakeBundle` with git: HEAD of `tree`, less every `have` this repository knows. */
export const gitBundle: MakeBundle = async (tree, haves) => {
  const known: string[] = [];
  for (const have of haves.slice(0, 64))
    if (SHA.test(have) && (await git(tree, ["cat-file", "-e", `${have}^{commit}`])).ok)
      known.push(have);
  const dir = await mkdtemp(join(tmpdir(), "aftermath-runner-bundle-"));
  try {
    const file = join(dir, "merge.bundle");
    const made = await git(
      tree,
      ["bundle", "create", file, "HEAD", ...known.map((k) => `^${k}`)],
      10 * 60_000,
    );
    if (!made.ok) return { ok: false, why: made.err.split("\n").pop() ?? "git bundle failed" };
    const size = (await stat(file)).size;
    if (Math.ceil(size / 3) * 4 > MERGE_CHECK_BUNDLE_MAX_BYTES)
      return { ok: false, why: `the bundle is too big (${Math.round(size / 1e6)} MB)` };
    return { ok: true, base64: (await readFile(file)).toString("base64") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** How long past the check's own limit an answer may take (the runner's checkout and install). */
export const RUNNER_ANSWER_MARGIN_MS = 20 * 60_000;

const bracket = (address: string): string => (address.includes(":") ? `[${address}]` : address);

/**
 * `CallRunner` over the paired link: a proven connection, a signed upgrade, one `RunMergeCheck`
 * request, its `Exit`. A socket that closes first, an error, or no answer in time: `lost`. An
 * error `Exit` (an older runner that has no `RunMergeCheck`, or one that refused): `unavailable`.
 */
export const callRunnerOverLink =
  (linkOf: (machineId: string) => Promise<HostLink | undefined>): CallRunner =>
  async (machineId, payload, signal) => {
    const link = await linkOf(machineId);
    if (link === undefined) return { kind: "lost", detail: "no link to the runner machine" };
    const release = link.acquire();
    try {
      return await new Promise((resolve) => {
        let done = false;
        let ws: WebSocket | undefined;
        const finish = (v: Awaited<ReturnType<CallRunner>>) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          ws?.close();
          resolve(v);
        };
        // The merge stopped (the card left Merge): the socket closes, which stops the check there.
        const abort = () => finish({ kind: "lost", detail: "stopped" });
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => {
          ws?.terminate();
          finish({ kind: "lost", detail: "the runner machine did not answer in time" });
        }, payload.timeoutMs + RUNNER_ANSWER_MARGIN_MS);
        link.verifiedSocket().then(
          ({ socket, route }) => {
            if (done) return void socket.destroy();
            ws = new WebSocket(`ws://${bracket(route.address)}:${route.port}${RPC_PATH}`, {
              createConnection: (() => socket) as never,
              headers: link.signedHeaders("GET", RPC_PATH),
              perMessageDeflate: false,
              maxPayload: REMOTE_WS_MAX_PAYLOAD_BYTES,
            });
            ws.once("unexpected-response", (_req, res) => {
              res.resume();
              socket.destroy();
              finish({
                kind: "lost",
                detail: `the runner machine refused the connection (HTTP ${res.statusCode ?? "?"})`,
              });
            });
            ws.once("error", (e) =>
              finish({
                kind: "lost",
                detail: `the link to the runner machine failed: ${e.message}`,
              }),
            );
            ws.once("close", () =>
              finish({
                kind: "lost",
                detail: "the link to the runner machine closed during the check",
              }),
            );
            ws.once("open", () =>
              ws?.send(
                JSON.stringify({
                  _tag: "Request",
                  id: "1",
                  tag: "RunMergeCheck",
                  payload,
                  headers: [],
                }),
              ),
            );
            ws.on("message", (data) => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(String(data));
              } catch {
                return;
              }
              for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
                const m = raw as {
                  _tag?: string;
                  requestId?: string;
                  exit?: { _tag?: string; value?: unknown };
                };
                if (m._tag === "Ping") ws?.send(JSON.stringify({ _tag: "Pong" }));
                if (m._tag === "Exit" && m.requestId === "1") {
                  const result =
                    m.exit?._tag === "Success" ? runnerResultOf(m.exit.value) : undefined;
                  return finish(
                    result === undefined
                      ? {
                          kind: "answer",
                          result: {
                            kind: "unavailable",
                            detail:
                              "the runner machine cannot run merge checks (update Aftermath there)",
                          },
                        }
                      : { kind: "answer", result },
                  );
                }
              }
            });
          },
          (e: unknown) =>
            finish({
              kind: "lost",
              detail: `the runner machine could not be reached: ${e instanceof Error ? e.message : String(e)}`,
            }),
        );
      });
    } finally {
      release();
    }
  };

/** A `RunMergeCheck` answer, checked loosely (clipped). */
export const runnerResultOf = (value: unknown): RunnerCheckResult | undefined => {
  const v = value as Record<string, unknown> | null;
  if (v === null || typeof v !== "object") return undefined;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(-max) : undefined);
  switch (v.kind) {
    case "passed":
      return { kind: "passed", skipsText: str(v.skipsText, 256 * 1024) ?? "" };
    case "failed":
      return {
        kind: "failed",
        exitCode:
          typeof v.exitCode === "number" && Number.isInteger(v.exitCode) ? v.exitCode : null,
        tail: str(v.tail, 64 * 1024) ?? "",
        timedOut: v.timedOut === true,
      };
    case "missing":
      return {
        kind: "missing",
        haves: Array.isArray(v.haves)
          ? v.haves.filter((h): h is string => typeof h === "string" && SHA.test(h)).slice(0, 64)
          : [],
      };
    case "unavailable":
      return {
        kind: "unavailable",
        detail: str(v.detail, 2000) ?? "the runner machine could not run the check",
      };
    default:
      return undefined;
  }
};

// ---------------------------------------------------------------- the runner (host side)

export interface RunnerCheckHostDeps {
  /**
   * Where the runner keeps each project's history (`merge/<repoKey>`, bare) and the scratch trees
   * (`trees/`): `runnerRootFor(dataDir)`, never inside the data dir (every check sandbox denies
   * reading the data dir, so a tree there could not read its own sources).
   */
  readonly root: string;
  /** The check sandbox for a tree on this machine (undefined: unavailable, the check is not run; null only in tests: unsandboxed). */
  readonly policy: (tree: string, cwd: string) => Promise<SandboxPolicy | null | undefined>;
  /** TEST seam: the check's run; defaults to `runCheck`. Null policy only in tests. */
  readonly runCheck?: typeof runCheck;
  /** TEST seam: the dependency install in the tree; defaults to the package manager's install. */
  readonly install?: (
    tree: string,
    packageManager: ProjectPackageManager,
  ) => Promise<
    { readonly ok: true } | { readonly ok: false; readonly tail: string; readonly card: boolean }
  >;
}

const REPO_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** The runner's folder for `dataDir`: beside it (as the worktrees folder is), never inside it. */
export const runnerRootFor = (dataDir: string): string => `${dataDir.replace(/[\\/]+$/, "")}-runner`;

/** The commits a runner's cache keeps per project (the newest by commit date); older ones are dropped. */
export const RUNNER_KEEP_COMMITS = 64;

/**
 * The check sandbox for a runner's tree: the harness's check policy with the tree as the project
 * (a plain clone with its own `.git` folder, as `projectGitDir` requires), no held worktrees.
 */
export const runnerCheckPolicy = (input: {
  readonly tree: string;
  readonly cwd: string;
  readonly prefs: SandboxPrefs;
  readonly home: string;
  readonly accountConfigDirs: ReadonlyArray<string>;
  readonly dataDir: string;
}): SandboxPolicy | undefined =>
  harnessCheckPolicy({
    projectRoot: input.tree,
    cwd: input.cwd,
    prefs: input.prefs,
    home: input.home,
    accountConfigDirs: input.accountConfigDirs,
    dataDir: input.dataDir,
    heldPaths: [],
  });

/** A check's folder inside the tree: relative, and never out of it. */
const safeDir = (dir: string): boolean =>
  dir === "" || (!isAbsolute(dir) && !normalize(dir).split(/[\\/]/).includes(".."));

const MANAGERS = new Set<string>(Object.keys(PACKAGE_MANAGER_INSTALLS));

/** The package manager's install in the tree (scripts off, as on the project's machine). */
const defaultInstall: NonNullable<RunnerCheckHostDeps["install"]> = async (tree, pm) => {
  const manager = PACKAGE_MANAGER_INSTALLS[pm];
  if (!manager.lockfiles.some((f) => existsSync(join(tree, f)))) return { ok: true };
  const outcome = await Effect.runPromise(
    runGroup({
      cwd: tree,
      command: manager.command({ berry: existsSync(join(tree, ".yarnrc.yml")) }),
      env: Object.fromEntries(
        Object.entries({ ...process.env, CI: "1" }).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      ),
      timeoutMs: 15 * 60_000,
    }),
  );
  return outcome.kind === "passed"
    ? { ok: true }
    : { ok: false, tail: outcome.tail, card: manager.outdated.test(outcome.tail) };
};

/**
 * Keeps the newest `RUNNER_KEEP_COMMITS` commits the runner was sent (`refs/runner/*`, by commit
 * date) and drops the rest; git then collects what nothing reaches any more (`gc --auto`).
 */
export const pruneCache = async (cache: string, keep: number = RUNNER_KEEP_COMMITS, spare?: string): Promise<void> => {
  const refs = await git(cache, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/runner"]);
  // `spare`: the ref just fetched (main's head, for the red-main check, is often older than the
  // merge commits held): never dropped before its check ran.
  const old = refs.out
    .split("\n")
    .filter((r) => r.startsWith("refs/runner/"))
    .slice(keep)
    .filter((r) => r !== spare);
  if (old.length === 0) return;
  for (const ref of old) await git(cache, ["update-ref", "-d", ref]);
  await git(cache, ["gc", "--auto", "--quiet"], 10 * 60_000);
};

/** `RunMergeCheck` on this machine as a runner. Never fails: what went wrong is the answer. */
export const makeRunnerCheckHost = (deps: RunnerCheckHostDeps) => {
  const unavailable = (detail: string): RunnerCheckResult => ({ kind: "unavailable", detail });
  const run = async (p: RunMergeCheckPayload, signal?: AbortSignal): Promise<RunnerCheckResult> => {
    if (
      !REPO_KEY.test(p.repoKey) ||
      !SHA.test(p.sha) ||
      !safeDir(p.dir) ||
      !MANAGERS.has(p.packageManager)
    )
      return unavailable("the request is malformed");
    const cache = join(deps.root, "merge", p.repoKey);
    if (!existsSync(join(cache, "HEAD"))) {
      await mkdir(cache, { recursive: true });
      const init = await git(cache, ["init", "--bare", "-q"]);
      if (!init.ok) return unavailable(`git init failed: ${init.err}`);
    }
    if (p.bundle !== null) {
      const dir = await mkdtemp(join(tmpdir(), "aftermath-runner-in-"));
      try {
        const file = join(dir, "in.bundle");
        await writeFile(file, Buffer.from(p.bundle, "base64"));
        const fetched = await git(
          cache,
          ["fetch", "-q", "--no-tags", file, `HEAD:refs/runner/${p.sha}`],
          10 * 60_000,
        );
        if (!fetched.ok)
          return unavailable(
            `the commit could not be taken: ${fetched.err.split("\n").pop() ?? "git fetch failed"}`,
          );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      await pruneCache(cache, RUNNER_KEEP_COMMITS, `refs/runner/${p.sha}`);
    }
    if (!(await git(cache, ["cat-file", "-e", `${p.sha}^{commit}`])).ok) {
      const refs = await git(cache, [
        "for-each-ref",
        "--sort=-committerdate",
        "--count=32",
        "--format=%(objectname)",
        "refs/runner",
      ]);
      return { kind: "missing", haves: refs.out.split("\n").filter((h) => SHA.test(h)) };
    }
    const trees = join(deps.root, "trees");
    await mkdir(trees, { recursive: true });
    const tree = await mkdtemp(join(trees, "merge-"));
    try {
      // A plain clone (its objects hard-linked from the cache), never a linked worktree: the check
      // sandbox takes only a tree whose `.git` is its own folder (`projectGitDir`).
      const cloned = await git(tree, ["clone", "-q", "--local", "--no-checkout", cache, "."], 5 * 60_000);
      const checkedOut = cloned.ok ? await git(tree, ["checkout", "-q", "--detach", p.sha], 5 * 60_000) : cloned;
      if (!checkedOut.ok)
        return unavailable(
          `the commit could not be checked out: ${checkedOut.err.split("\n").pop() ?? "git clone failed"}`,
        );
      const installed = await (deps.install ?? defaultInstall)(
        tree,
        p.packageManager as ProjectPackageManager,
      );
      if (!installed.ok) {
        // The card's lockfile out of date is the card's (as on the project's machine); anything else the runner's.
        if (installed.card)
          return { kind: "failed", exitCode: 1, tail: installed.tail, timedOut: false };
        return unavailable(
          `the dependency install failed on the runner: ${installed.tail.split("\n").slice(-5).join(" ")}`,
        );
      }
      const cwd = p.dir === "" ? tree : join(tree, p.dir);
      const policy = await deps.policy(tree, cwd);
      if (policy === undefined) return unavailable("the runner's check sandbox is unavailable");
      const outcome = await Effect.runPromise(
        (deps.runCheck ?? runCheck)({
          cwd,
          command: p.command,
          sandbox: policy,
          env: { ...p.env, ...checkCacheEnv(tree) },
          timeoutMs: p.timeoutMs,
        }),
        signal === undefined ? undefined : { signal },
      );
      return outcome.kind === "passed"
        ? {
            kind: "passed",
            skipsText: outcome.skips === undefined ? "" : JSON.stringify(outcome.skips),
          }
        : outcome;
    } finally {
      await rm(tree, { recursive: true, force: true });
    }
  };
  return {
    /** `signal`: the asking Mac went away (its link dropped): the check is stopped. */
    run: (p: RunMergeCheckPayload, signal?: AbortSignal): Promise<RunnerCheckResult> =>
      run(p, signal).catch((e: unknown) =>
        unavailable(`the runner failed: ${e instanceof Error ? e.message : String(e)}`),
      ),
  };
};
export type RunnerCheckHost = ReturnType<typeof makeRunnerCheckHost>;
