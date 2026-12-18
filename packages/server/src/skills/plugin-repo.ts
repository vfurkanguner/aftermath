import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * Plugins' "Add from a repo" (UI v3 P8c): `claude plugin marketplace add <source>`, as `/plugin
 * marketplace add` does in a chat. The source is checked first (`pluginRepoSourceProblem`) and goes
 * to the CLI as one argument after fixed words, never through a shell. Which marketplaces
 * it added is read from `known_marketplaces.json` before and after.
 */

/** The CLI is killed past this (it clones the repository). */
export const PLUGIN_REPO_TIMEOUT_MS = 120_000;
const OUTPUT_MAX = 256 * 1024;
const MESSAGE_MAX = 300;
/** A terminal colour code (ESC [ … m), as the CLI may print one. */
const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export interface PluginCliRun {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

export type PluginCliResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** The CLI's last meaningful line of output, short, for the error the page shows. */
export const cliFailureText = (stderr: string, stdout: string): string => {
  const lines = `${stderr}\n${stdout}`
    .split("\n")
    .map((l) => l.replace(ANSI_COLOUR, "").trim())
    .filter((l) => l !== "");
  const line = lines.find((l) => /error|fail|not found|invalid/i.test(l)) ?? lines[lines.length - 1] ?? "";
  return (line === "" ? "Claude Code could not add that repository." : line).slice(0, MESSAGE_MAX);
};

/** Runs the CLI once; never throws. */
export const runPluginCli = (run: PluginCliRun): Promise<PluginCliResult> =>
  new Promise((resolve) => {
    execFile(
      run.file,
      [...run.args],
      { env: run.env, timeout: PLUGIN_REPO_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: OUTPUT_MAX, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ ok: true });
        const timedOut = (error as { killed?: boolean }).killed === true;
        resolve({ ok: false, message: timedOut ? "Adding the repository took too long." : cliFailureText(String(stderr), String(stdout)) });
      },
    );
  });

/** The marketplace names `known_marketplaces.json` lists now (none when it is missing or unreadable). */
export const knownMarketplaces = async (configDir: string): Promise<ReadonlySet<string>> => {
  try {
    const parsed = JSON.parse(await readFile(join(configDir, "plugins", "known_marketplaces.json"), "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? new Set(Object.keys(parsed)) : new Set();
  } catch {
    return new Set();
  }
};

/** The `claude` arguments that add `source`. */
export const marketplaceAddArgs = (source: string): ReadonlyArray<string> => ["plugin", "marketplace", "add", source];
