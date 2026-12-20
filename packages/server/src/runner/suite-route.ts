import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { decodeRunnerJob, RUNNER_BUNDLE_MAX_BYTES, RUNNER_HEARTBEAT_MS, RUNNER_JOB_MAX_BYTES, type RunnerSuiteAnswer } from "@aftermath/contracts";
import { Effect, Fiber } from "effect";
import { type RunnerDeps, runRunnerJob } from "./suite-host.js";

/*
 * AFT-628: the runner's `POST /runner/suite` (`RUNNER_SUITE_PATH`), reached only over a paired,
 * signed link (the access guard admits this Mac's own owner devices: `access.ts`). The body is the
 * job's JSON line, then the git bundle (written to a temp file). The answer is NDJSON: a beat
 * every `RUNNER_HEARTBEAT_MS`, then the answer line. The board closing the connection stops the
 * job (its suite's process tree is killed by `runSuite`'s interrupt).
 */

const send = (res: ServerResponse, line: unknown) => {
  if (!res.writableEnded) res.write(`${JSON.stringify(line)}\n`);
};

/** Reads the job line, then streams the rest into `file`; null with why when the body is bad. */
const readBody = (req: IncomingMessage, file: string): Promise<{ job: unknown } | { error: string }> =>
  new Promise((resolve) => {
    let head = Buffer.alloc(0);
    let job: unknown;
    let out: ReturnType<typeof createWriteStream> | null = null;
    let size = 0;
    let settled = false;
    const settle = (v: { job: unknown } | { error: string }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    req.on("data", (chunk: Buffer) => {
      if (out !== null) {
        size += chunk.length;
        if (size > RUNNER_BUNDLE_MAX_BYTES) {
          req.destroy();
          settle({ error: "the bundle is too large" });
          return;
        }
        out.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(0x0a);
      if (nl < 0) {
        if (head.length > RUNNER_JOB_MAX_BYTES) {
          req.destroy();
          settle({ error: "the job is too large" });
        }
        return;
      }
      try {
        job = JSON.parse(head.subarray(0, nl).toString("utf8"));
      } catch {
        req.destroy();
        return settle({ error: "the job could not be read" });
      }
      out = createWriteStream(file, { mode: 0o600 });
      const rest = head.subarray(nl + 1);
      size = rest.length;
      out.write(rest);
    });
    req.once("end", () => {
      if (out === null) return settle({ error: "the job came without its bundle" });
      out.end(() => settle({ job }));
    });
    req.once("error", () => settle({ error: "the connection was lost" }));
  });

export const handleRunnerSuite = async (req: IncomingMessage, res: ServerResponse, deps: RunnerDeps): Promise<void> => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  await mkdir(join(deps.root, "incoming"), { recursive: true });
  const dir = await mkdtemp(join(deps.root, "incoming", "job-"));
  const bundle = join(dir, "job.bundle");
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  const beat = setInterval(() => send(res, { _: "beat" }), RUNNER_HEARTBEAT_MS);
  try {
    const body = await readBody(req, bundle);
    const answerOf = async (): Promise<RunnerSuiteAnswer> => {
      if ("error" in body) return { kind: "refused", runner: deps.name, stage: "fetch", message: body.error };
      const job = decodeRunnerJob(body.job);
      if (job === null) return { kind: "refused", runner: deps.name, stage: "fetch", message: "the job could not be read" };
      const fiber = Effect.runFork(runRunnerJob(deps, job, bundle));
      // The board went away: the job stops (and its suite's tree with it).
      const stop = () => void Effect.runFork(Fiber.interrupt(fiber));
      res.once("close", stop);
      const exit = await Effect.runPromiseExit(Fiber.join(fiber));
      res.off("close", stop);
      return exit._tag === "Success" ? exit.value : { kind: "refused", runner: deps.name, stage: "run", message: "stopped" };
    };
    send(res, { _: "answer", ...(await answerOf()) });
  } finally {
    clearInterval(beat);
    if (!res.writableEnded) res.end();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};
