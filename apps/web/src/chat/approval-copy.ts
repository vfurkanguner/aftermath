import { approvalAccess } from "@aftermath/contracts";

/**
 * The visible line under "Always allow this folder": the folder it remembers (it can be a whole
 * repo), and that it grants writes there too, even on a read ask.
 */
export const folderLine = (folder: string): string =>
  `Remembers ${folder}: reads and writes there stop asking.`;

/**
 * The visible line under "Always allow all worktrees of this repo" (a Claude Code worktree's ask):
 * the `.claude/worktrees` folder it remembers, worktrees made later included.
 */
export const worktreesLine = (folder: string): string =>
  `All worktrees remembers ${folder}, new ones included.`;

/** The line under an approval card's title: why the request needs an answer. */
export const reasonLine = (part: {
  reason: "ask-mode" | "outside-cwd" | "device-install";
  toolName: string;
  path: string | null;
}): string | null => {
  const path = part.path ?? "unknown path";
  if (part.reason === "outside-cwd") {
    const access = approvalAccess(part.toolName);
    return access === "run"
      ? `Runs a command touching ${path}`
      : access === "read"
        ? `Reads outside the project: ${path}`
        : `Writes outside the project: ${path}`;
  }
  // A sandboxed chat's install; the app then runs on this Mac, outside the sandbox.
  return part.reason === "device-install"
    ? `Installs this build on the device (it runs outside the sandbox): ${path}`
    : null;
};
