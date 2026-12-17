import { DETECTABLE_AGENTS, type DetectableAgent, type DetectedAgent } from "@aftermath/contracts";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childPathDirs, loginPathReady } from "../login-path.js";

/*
 * Onboarding's "Agents on this Mac" (UI v2): which coding agents are installed. A file check only:
 * nothing is run, no config or credential is opened. A CLI counts when its command is an
 * executable file on the PATH Aftermath starts agents with; Antigravity is an app, so its bundle in
 * Applications counts too.
 */

/** The command each agent installs. */
const COMMANDS: Readonly<Record<DetectableAgent, string>> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  antigravity: "antigravity",
  muse: "muse",
};

/** Where an app bundle may sit, besides the PATH (`~` is the owner's home). */
const APP_BUNDLES: Readonly<Partial<Record<DetectableAgent, ReadonlyArray<string>>>> = {
  antigravity: ["/Applications/Antigravity.app", "~/Applications/Antigravity.app"],
};

export interface DetectInputs {
  readonly pathDirs: ReadonlyArray<string>;
  readonly home: string;
  /** Whether `path` is an executable file. */
  readonly isExecutable: (path: string) => boolean;
  /** Whether `path` is a directory (an app bundle). */
  readonly isDir: (path: string) => boolean;
}

/** Each agent, in the onboarding's order, found or not, and where. Pure over its inputs. */
export const detectAgents = ({ pathDirs, home, isExecutable, isDir }: DetectInputs): DetectedAgent[] =>
  DETECTABLE_AGENTS.map((id) => {
    const onPath = pathDirs.map((dir) => join(dir, COMMANDS[id])).find(isExecutable);
    const bundle = (APP_BUNDLES[id] ?? []).map((p) => (p.startsWith("~/") ? join(home, p.slice(2)) : p)).find(isDir);
    const path = onPath ?? bundle ?? null;
    return { id, found: path !== null, path };
  });

const isExecutable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** This Mac's agents, once the login-shell PATH is known (or its wait gave up). */
export const detectInstalledAgents = async (): Promise<DetectedAgent[]> => {
  await loginPathReady();
  return detectAgents({ pathDirs: childPathDirs(), home: homedir(), isExecutable, isDir });
};
