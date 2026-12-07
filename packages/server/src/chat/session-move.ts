import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { transcriptFileName } from "@aftermath/contracts";

/*
 * Moving a chat to another account (`SetThreadAccount`): the Claude CLI keeps a session's
 * transcript under its config dir, in `projects/<the cwd, encoded>/` (`transcriptFileName`, plus a
 * `<session id>/` folder of subagent transcripts). Another account has its own config dir, so its
 * resume would miss the session. This copies those files across, unread, keeping the encoded-cwd
 * folder name the CLI chose. Nothing here parses a transcript.
 */

/** The CLI's own default home, the default account's config dir (`configDir: null`). */
const DEFAULT_CONFIG_DIR = (): string => join(homedir(), ".claude");
const PROJECTS_DIR = "projects";
/** Session ids are UUIDs: anything else is never joined into a path. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/**
 * Copies the session's transcript (and its subagent folder) from one account's config dir to
 * another's, overwriting an older copy there (a chat moved back carries its newer turns). `false`
 * when there was nothing to copy or a copy failed: the next turn's resume then misses and the
 * turn starts a fresh session with a notice.
 */
export const copySessionTranscript = async (
  fromConfigDir: string | null,
  toConfigDir: string | null,
  sessionId: string,
): Promise<boolean> => {
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  const from = join(fromConfigDir ?? DEFAULT_CONFIG_DIR(), PROJECTS_DIR);
  const to = join(toConfigDir ?? DEFAULT_CONFIG_DIR(), PROJECTS_DIR);
  if (from === to) return true;
  try {
    const folders = await readdir(from, { withFileTypes: true });
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const transcript = join(from, folder.name, transcriptFileName(sessionId));
      if (!(await exists(transcript))) continue;
      const target = join(to, folder.name);
      await mkdir(target, { recursive: true });
      await cp(transcript, join(target, transcriptFileName(sessionId)), { force: true });
      const subagents = join(from, folder.name, sessionId);
      if (await exists(subagents)) {
        await cp(subagents, join(target, sessionId), { recursive: true, force: true });
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
};
