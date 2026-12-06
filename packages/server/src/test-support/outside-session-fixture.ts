import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Test-only: a Claude Code transcript as the CLI writes it, `<configDir>/projects/<encoded cwd>/
 * <session id>.jsonl`. Tests write it so the SDK's own readers (never a parser of ours) read it.
 */

/** The CLI's folder name for a project dir (non-alphanumerics become `-`; short paths only). */
export const encodedProjectDir = (dir: string): string => dir.replace(/[^a-zA-Z0-9]/g, "-");

export interface FixtureSession {
  readonly configDir: string;
  /** The session's cwd (the project root, realpath'd). */
  readonly cwd: string;
  readonly sessionId: string;
  /** `cli` (a terminal session) or `sdk-ts` (a programmatic one, which the list leaves out). */
  readonly entrypoint?: "cli" | "sdk-ts";
  readonly prompt: string;
  readonly reply: string;
  readonly branch?: string;
  readonly at?: Date;
}

/** Writes a two-turn-step transcript: the prompt, a reply with a Bash call, its result, a last reply. */
export const writeFixtureSession = (s: FixtureSession): string => {
  const dir = join(s.configDir, "projects", encodedProjectDir(s.cwd));
  mkdirSync(dir, { recursive: true });
  const timestamp = (s.at ?? new Date(Date.now() - 10 * 60_000)).toISOString();
  const base = {
    sessionId: s.sessionId,
    cwd: s.cwd,
    timestamp,
    entrypoint: s.entrypoint ?? "cli",
    version: "2.1.0",
    gitBranch: s.branch ?? "main",
    isSidechain: false,
    userType: "external",
  };
  const lines = [
    { ...base, type: "user", uuid: `${s.sessionId}-u1`, parentUuid: null, message: { role: "user", content: s.prompt } },
    {
      ...base,
      type: "assistant",
      uuid: `${s.sessionId}-a1`,
      parentUuid: `${s.sessionId}-u1`,
      message: {
        id: `msg-${s.sessionId}-1`,
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          { type: "text", text: "Checking the files." },
          { type: "tool_use", id: `toolu-${s.sessionId}`, name: "Bash", input: { command: "ls" } },
        ],
      },
    },
    {
      ...base,
      type: "user",
      uuid: `${s.sessionId}-u2`,
      parentUuid: `${s.sessionId}-a1`,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu-${s.sessionId}`, content: "README.md" }] },
    },
    {
      ...base,
      type: "assistant",
      uuid: `${s.sessionId}-a2`,
      parentUuid: `${s.sessionId}-u2`,
      message: { id: `msg-${s.sessionId}-2`, role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: s.reply }] },
    },
  ];
  const file = join(dir, `${s.sessionId}.jsonl`);
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
};
