import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { utilityProcess, type UtilityProcess } from "electron";

const READY_TIMEOUT_MS = 10_000;
const TOKEN_BYTES = 32;
const ENV_PREFIX = "AFTERMATH_";
const here = path.dirname(fileURLToPath(import.meta.url));

export interface RunningServer {
  readonly port: number;
  readonly token: string;
  readonly child: UtilityProcess;
}

/** Resolves the server entry: the monorepo build output next to the desktop app. */
const serverMainPath = (): string => {
  const candidate = path.resolve(here, "../../../packages/server/dist/main.js");
  if (!existsSync(candidate)) {
    throw new Error(`Server bundle not found at ${candidate}. Run the server build first.`);
  }
  return candidate;
};

/** Every AFTERMATH_* variable of the main process is forwarded to the server child. */
const childEnv = (token: string, version: string): Record<string, string> => {
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(ENV_PREFIX) && value !== undefined) forwarded[key] = value;
  }
  return { ...forwarded, AFTERMATH_TOKEN: token, AFTERMATH_VERSION: version };
};

type ReadyMessage = { type: "ready"; port: number } | { type: "failed"; message: string };

const asReadyMessage = (value: unknown): ReadyMessage | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.type === "ready" && typeof v.port === "number") return { type: "ready", port: v.port };
  if (v.type === "failed" && typeof v.message === "string") {
    return { type: "failed", message: v.message };
  }
  return undefined;
};

export const startServerProcess = (version: string): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    const token = randomBytes(TOKEN_BYTES).toString("hex");
    const child = utilityProcess.fork(serverMainPath(), [], {
      env: childEnv(token, version),
      stdio: "inherit",
    });
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (message: string) =>
      settle(() => {
        child.kill();
        reject(new Error(message));
      });
    const timer = setTimeout(
      () => fail(`Server did not report ready within ${READY_TIMEOUT_MS / 1000}s`),
      READY_TIMEOUT_MS,
    );
    child.on("message", (raw) => {
      const msg = asReadyMessage(raw);
      if (msg?.type === "ready") settle(() => resolve({ port: msg.port, token, child }));
      else if (msg?.type === "failed") fail(msg.message);
    });
    child.on("exit", (code) => fail(`Server exited with code ${code} before it was ready`));
  });
