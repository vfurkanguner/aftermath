import { Worker } from "node:worker_threads";
import { EditRefused } from "@aftermath/contracts";
import type { PdfAsk, PdfMessage, PdfOp, PdfOps } from "./protocol.js";

/*
 * Reads and changes PDFs. Each request runs in a thread of its own (`worker.ts`) with a limit on its
 * time and its memory: these files come from anywhere. Rejects with an `EditRefused` in words for
 * whoever asked.
 */

const TIMEOUT_MS = 90_000;
const HEAP_MB = 1_024;
/** At once; the rest wait their turn. */
const AT_ONCE = 2;

export const PDF_COPY = {
  slow: "This PDF took too long to read.",
  failed: "This PDF could not be read or changed. It may be damaged.",
} as const;

let running = 0;
const queue: Array<() => void> = [];
const turn = async (): Promise<void> => {
  if (running >= AT_ONCE) await new Promise<void>((go) => queue.push(go));
  else running++;
};
const done = (): void => {
  const next = queue.shift();
  if (next === undefined) running--;
  else next();
};

const tableOf = async (name: string): Promise<Uint8Array | null> => {
  const { default: tables } = await import("virtual:aftermath-pdf-cmaps");
  const found = Object.hasOwn(tables, name) ? tables[name] : undefined;
  return found === undefined ? null : new Uint8Array(Buffer.from(found, "base64"));
};

export const pdfWork = async <O extends PdfOp>(op: O, file: Uint8Array, ask: PdfOps[O]["ask"], timeoutMs = TIMEOUT_MS): Promise<PdfOps[O]["answer"]> => {
  await turn();
  try {
    const { default: script } = await import("virtual:aftermath-pdf-worker");
    return await new Promise<PdfOps[O]["answer"]>((resolve, reject) => {
      const worker = new Worker(script, { eval: true, env: {}, workerData: { op, file, ...ask } as unknown as PdfAsk, resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } });
      worker.unref();
      let over = false;
      const end = (settle: () => void): void => {
        over = true;
        clearTimeout(timer);
        void worker.terminate();
        settle();
      };
      const fail = (message: string, why: string): void => {
        if (over) return;
        console.error(`[server] pdf: ${op} failed (${why})`);
        end(() => reject(new EditRefused(message)));
      };
      const timer = setTimeout(() => fail(PDF_COPY.slow, "timeout"), timeoutMs);
      worker.on("message", (m: PdfMessage) => {
        if (m.type === "done") end(() => resolve(m.answer as PdfOps[O]["answer"]));
        else if (m.type === "refused") end(() => reject(new EditRefused(m.message)));
        else if (m.type === "failed") fail(PDF_COPY.failed, "error");
        else void tableOf(m.name).then((bytes) => worker.postMessage({ name: m.name, bytes }));
      });
      worker.on("error", (e) => fail(PDF_COPY.failed, (e as { code?: string }).code ?? "crash"));
      worker.on("exit", () => fail(PDF_COPY.failed, "exit"));
    });
  } finally {
    done();
  }
};
