import { expect, test } from "vite-plus/test";
import { bashCommand, folderLine, reasonLine, worktreesLine } from "./approval-copy";

// The folder "Always allow this folder" remembers, in the card's visible text; a read ask grants
// writes there too, so the line says so.
test("folderLine names the folder and that writes stop asking too", () =>
  expect(folderLine("/Users/me/repo")).toBe("Remembers /Users/me/repo: reads and writes there stop asking."));

// "Always allow all worktrees of this repo": the `.claude/worktrees` folder, later worktrees too.
test("worktreesLine names the worktrees folder and that new worktrees stop asking", () =>
  expect(worktreesLine("/r/.claude/worktrees")).toBe(
    "All worktrees: remembers /r/.claude/worktrees, new worktrees included.",
  ));

test.each([
  [{ reason: "outside-cwd", toolName: "Write", path: "/x/a" }, "Writes outside the project: /x/a"],
  [{ reason: "outside-cwd", toolName: "Edit", path: null }, "Writes outside the project: unknown path"],
  [{ reason: "outside-cwd", toolName: "Bash", path: "/x" }, "Runs a command touching /x"],
  [{ reason: "outside-cwd", toolName: "Read", path: "/x/a" }, "Reads outside the project: /x/a"],
  [
    { reason: "device-install", toolName: "mcp__aftermath-device__device_install_app", path: "/b.app" },
    "Installs this build on the device (it runs outside the sandbox): /b.app",
  ],
  [{ reason: "ask-mode", toolName: "Write", path: null }, null],
] as const)("reasonLine(%o)", (part, line) => expect(reasonLine(part)).toBe(line));

// The Bash code line shows the bare command after its `$`, not the "Run `…`" summary.
test("bashCommand is a Bash call's command, null otherwise", () => {
  expect(bashCommand({ toolName: "Bash", input: { command: "git status" } })).toBe("git status");
  expect(bashCommand({ toolName: "Bash", input: { command: "" } })).toBeNull();
  expect(bashCommand({ toolName: "Bash", input: null })).toBeNull();
  expect(bashCommand({ toolName: "Write", input: { command: "git status" } })).toBeNull();
});
