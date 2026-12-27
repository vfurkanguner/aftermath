import { bundledClaudePath } from "@aftermath/agent-claude";
import { type AgentId, DETECTABLE_AGENTS, type DetectableAgent, type DetectedAgent } from "@aftermath/contracts";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childPathDirs, loginPathReady, refreshLoginPath } from "../login-path.js";

/*
 * Onboarding's "Agents on this Mac" (UI v2): which coding agents are installed. A file check only:
 * nothing is run, no config or credential is opened. A CLI counts when its command is an
 * executable file on the PATH Aftermath starts agents with; Antigravity is an app, so its bundle in
 * Applications counts too.
 */

/** The command(s) each agent installs, in preference order. */
const COMMANDS: Readonly<Record<DetectableAgent, ReadonlyArray<string>>> = {
  claude: ["claude"],
  codex: ["codex"],
  gemini: ["gemini"],
  antigravity: ["agy", "antigravity"],
  muse: ["muse"],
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
  /** Optional bundled CLI paths shipped with Aftermath (e.g. Claude Code SDK binary). */
  readonly bundled?: Readonly<Partial<Record<DetectableAgent, string | undefined>>>;
}

/** Each agent, in the onboarding's order, found or not, and where. Pure over its inputs. */
export const detectAgents = ({ pathDirs, home, isExecutable, isDir, bundled }: DetectInputs): DetectedAgent[] =>
  DETECTABLE_AGENTS.map((id) => {
    const onPath = COMMANDS[id]
      .flatMap((cmd) => pathDirs.map((dir) => join(dir, cmd)))
      .find(isExecutable);
    const bundle = (APP_BUNDLES[id] ?? []).map((p) => (p.startsWith("~/") ? join(home, p.slice(2)) : p)).find(isDir);
    const bundledBin = bundled?.[id];
    const shipped = bundledBin !== undefined && isExecutable(bundledBin) ? bundledBin : undefined;
    const path = onPath ?? bundle ?? shipped ?? null;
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
export const detectInstalledAgents = async (opts?: { readonly refresh?: boolean }): Promise<DetectedAgent[]> => {
  if (opts?.refresh) await refreshLoginPath();
  else await loginPathReady();
  return detectAgents({
    pathDirs: childPathDirs(),
    home: homedir(),
    isExecutable,
    isDir,
    bundled: { claude: bundledClaudePath() },
  });
};

/** Whether the command Aftermath runs `agent` with is here to run (Claude's ships with the app; an app bundle alone is not enough). */
export const agentCliInstalled = async (agent: AgentId): Promise<boolean> => {
  if (agent === "claude") return true;
  await loginPathReady();
  return childPathDirs().some((dir) => isExecutable(join(dir, COMMANDS[agent][0]!)));
};
