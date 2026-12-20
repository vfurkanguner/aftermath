import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { decodeRunnerJob, RUNNER_BUNDLE_MAX_BYTES, RUNNER_HEARTBEAT_MS, RUNNER_JOB_MAX_BYTES, type RunnerSuiteAnswer } from "@aftermath/contracts";
import { Effect, Fiber } from "effect";
import { type RunnerDeps, runRunnerJob } from "./suite-host.js";

/*
 * AFT-628: the runner's `POST /runner/suite` (`RUNNER_SUITE_PATH`), reached only over a paired,
 * signed link, from one of the owner's own devices (the LAN app's route checks `isOwner`). The
 * body is the job's JSON line, then the git bundle (written to a temp file). The answer is NDJSON:
 * a beat every `RUNNER_HEARTBEAT_MS`, then the answer line. The board closing the connection stops
 * the job (its suite's process tree is killed by `runSuite`'s interrupt).
 */

/** Reads the job line, then streams the rest into `file`. */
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

/**
 * Serves one job: the answer's NDJSON lines go to the returned stream (beats, then the answer),
 * which ends after it. `incoming`'s socket closing stops the job.
 */
export const serveRunnerSuite = (incoming: IncomingMessage, deps: RunnerDeps): PassThrough => {
  const out = new PassThrough();
  const send = (line: unknown) => {
    if (!out.writableEnded) out.write(`${JSON.stringify(line)}\n`);
  };
  void (async () => {
    const beat = setInterval(() => send({ _: "beat" }), RUNNER_HEARTBEAT_MS);
    let dir: string | null = null;
    try {
      await mkdir(join(deps.root, "incoming"), { recursive: true });
      dir = await mkdtemp(join(deps.root, "incoming", "job-"));
      const bundle = join(dir, "job.bundle");
      const body = await readBody(incoming, bundle);
      const answerOf = async (): Promise<RunnerSuiteAnswer> => {
        if ("error" in body) return { kind: "refused", runner: deps.name, stage: "fetch", message: body.error };
        const job = decodeRunnerJob(body.job);
        if (job === null) return { kind: "refused", runner: deps.name, stage: "fetch", message: "the job could not be read" };
        const fiber = Effect.runFork(runRunnerJob(deps, job, bundle));
        // The board went away: the job stops (and its suite's tree with it).
        const stop = () => void Effect.runFork(Fiber.interrupt(fiber));
        incoming.socket.once("close", stop);
        const exit = await Effect.runPromiseExit(Fiber.join(fiber));
        incoming.socket.off("close", stop);
        return exit._tag === "Success" ? exit.value : { kind: "refused", runner: deps.name, stage: "run", message: "stopped" };
      };
      send({ _: "answer", ...(await answerOf()) });
    } catch {
      send({ _: "answer", kind: "refused", runner: deps.name, stage: "fetch", message: "the runner could not take the job" });
    } finally {
      clearInterval(beat);
      out.end();
      if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  })();
  return out;
};

/** The route on a plain Node server (a stand-in runner host in tests). */
export const handleRunnerSuite = (req: IncomingMessage, res: ServerResponse, deps: RunnerDeps): void => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  serveRunnerSuite(req, deps).pipe(res);
};
