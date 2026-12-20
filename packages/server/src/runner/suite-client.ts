import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import {
  decodeRunnerAnswer,
  RUNNER_ANSWER_MAX_BYTES,
  RUNNER_SILENT_MS,
  RUNNER_SUITE_PATH,
  runnerRefusedCopy,
  type RunnerStage,
  type RunnerSuiteAnswer,
  type RunnerSuiteJob,
  safeRelativePath,
} from "@aftermath/contracts";
import type { SuiteOutcome } from "../kanban/test-run.js";
import { RUNNER_REF_PREFIX, RUNNER_REPORT_DIR_TOKEN } from "./suite-host.js";

/*
 * AFT-628, the board's side: a card's suite sent to a runner over the paired link.
 *
 * - `bundleFor`: the exact commit (and its base) as a git bundle, from the card's own repository,
 *   under two short-lived refs (`refs/aftermath/runner/<runId>`, `…-base`), removed once it is
 *   written. The runner keeps every commit it was sent, so a later bundle could leave them out;
 *   today each bundle is whole.
 * - `sendRunnerJob`: one signed POST (`RUNNER_SUITE_PATH`): the job's JSON line, then the bundle.
 *   The runner answers NDJSON: a `{"_":"beat"}` line every `RUNNER_HEARTBEAT_MS` while it works,
 *   then one `{"_":"answer",…}`. Nothing for `RUNNER_SILENT_MS`, a closed connection or an
 *   unreadable answer: the link is lost (`refused`, stage `link`).
 * - `outcomeOfAnswer`: the answer's files written into the board's own report folder and its
 *   outcome's report paths pointed there: the card's Test result reads as a local run's.
 */

/** The `HostLink` parts a job needs (a proven connection and signed headers). */
export interface RunnerLink {
  readonly hostName: string;
  readonly verifiedSocket: () => Promise<{ readonly socket: Duplex }>;
  readonly signedHeaders: (method: string, pathAndQuery: string) => Record<string, string>;
}

const git = (cwd: string, args: ReadonlyArray<string>): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: error === null, out: error === null ? stdout.trim() : `${stderr}`.trim() }),
    );
  });

/** A git bundle of `sha` and `baseSha` from `repo` (a temp file the caller removes), or null with why. */
export const bundleFor = async (repo: string, runId: string, sha: string, baseSha: string): Promise<{ path: string } | { error: string }> => {
  const head = `${RUNNER_REF_PREFIX}/${runId}`;
  const base = `${RUNNER_REF_PREFIX}/${runId}-base`;
  const dir = await mkdtemp(join(tmpdir(), "aftermath-runner-"));
  const path = join(dir, "job.bundle");
  try {
    for (const [ref, at] of [
      [head, sha],
      [base, baseSha],
    ] as const) {
      const r = await git(repo, ["update-ref", ref, at]);
      if (!r.ok) return { error: r.out };
    }
    const made = await git(repo, ["bundle", "create", "--quiet", path, head, base]);
    return made.ok ? { path } : { error: made.out };
  } finally {
    await git(repo, ["update-ref", "-d", head]);
    await git(repo, ["update-ref", "-d", base]);
  }
};

const refused = (runner: string, stage: RunnerStage, message: string): RunnerSuiteAnswer => ({ kind: "refused", runner, stage, message });

/** Sends one job and its bundle; resolves with the runner's answer (a lost link is `refused` at `link`). */
export const sendRunnerJob = (
  link: RunnerLink,
  job: RunnerSuiteJob,
  bundle: string,
  options: { readonly silentMs?: number; readonly signal?: AbortSignal } = {},
): Promise<RunnerSuiteAnswer> =>
  new Promise((resolve) => {
    let done = false;
    const silentMs = options.silentMs ?? RUNNER_SILENT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (answer: RunnerSuiteAnswer) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(answer);
    };
    const lost = (why: string) => finish(refused(link.hostName, "link", why));
    const beat = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => lost(`nothing from the runner for ${Math.round(silentMs / 1000)} s`), silentMs);
    };
    const onAbort = () => lost("stopped");
    options.signal?.addEventListener("abort", onAbort);
    const req = httpRequest({
      method: "POST",
      path: RUNNER_SUITE_PATH,
      headers: { ...link.signedHeaders("POST", RUNNER_SUITE_PATH), connection: "close", "content-type": "application/octet-stream" },
      host: "remote",
      createConnection: ((_options: unknown, ready: (err: Error | null, socket?: Duplex) => void) => {
        link.verifiedSocket().then(
          ({ socket }) => ready(null, socket),
          (e: unknown) => ready(e instanceof Error ? e : new Error(String(e))),
        );
        return undefined;
      }) as never,
    });
    beat();
    req.once("error", (e) => lost(e.message));
    req.once("response", (res: IncomingMessage) => {
      if (res.statusCode !== 200) {
        res.resume();
        return lost(`the runner answered ${res.statusCode ?? "?"}`);
      }
      let buffered = "";
      let size = 0;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        beat();
        size += chunk.length;
        if (size > RUNNER_ANSWER_MAX_BYTES) return lost("the runner's answer was too large");
        buffered += chunk;
        let nl: number;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          let parsed: { _?: unknown } | null = null;
          try {
            parsed = JSON.parse(line) as { _?: unknown };
          } catch {
            return lost("the runner's answer could not be read");
          }
          if (parsed?._ !== "answer") continue;
          const answer = decodeRunnerAnswer(parsed);
          return answer === null ? lost("the runner's answer could not be read") : finish(answer);
        }
      });
      res.once("end", () => lost("the runner closed the connection before it answered"));
      res.once("error", (e) => lost(e.message));
    });
    req.write(`${JSON.stringify(job)}\n`);
    const file = createReadStream(bundle);
    file.once("error", () => lost("the bundle could not be read"));
    file.pipe(req);
  });

/**
 * The answer as the card's Test outcome: a refused job is the harness's error (no round), a ran
 * one's files are written into `reportDir` and its outcome's report paths point there.
 */
export const outcomeOfAnswer = async (answer: RunnerSuiteAnswer, reportDir: string): Promise<SuiteOutcome> => {
  if (answer.kind === "refused") {
    const message = runnerRefusedCopy(answer.runner, answer.stage, answer.message);
    return { kind: "error", message, harness: `runner ${answer.stage}` };
  }
  await mkdir(reportDir, { recursive: true });
  for (const f of answer.files) {
    if (!safeRelativePath(f.path)) continue;
    const path = join(reportDir, ...f.path.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(f.content, "base64"), { mode: 0o600 });
  }
  const text = JSON.stringify(answer.outcome).split(RUNNER_REPORT_DIR_TOKEN).join(JSON.stringify(reportDir).slice(1, -1));
  const outcome = JSON.parse(text) as SuiteOutcome;
  const kinds: ReadonlyArray<string> = ["passed", "failed", "incomplete", "error"];
  if (outcome === null || typeof outcome !== "object" || !kinds.includes((outcome as { kind?: string }).kind ?? "")) {
    return { kind: "error", message: runnerRefusedCopy(answer.runner, "link", "its outcome could not be read"), harness: "runner link" };
  }
  return outcome;
};

/** A bundle's temp folder, removed. */
export const dropBundle = async (bundle: string): Promise<void> => {
  if (await stat(bundle).then(() => true, () => false)) await rm(dirname(bundle), { recursive: true, force: true });
};
