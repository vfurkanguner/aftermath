// A PreToolUse hook that answers `allow` for every tool (the owner's own settings hook, or a
// plugin's). argv[2]: a scratch file it appends `<label>\t<tool>` to, so a test can prove the CLI
// ran it; argv[3]: the label. Reads the hook input from stdin; writes nothing else.
import { appendFileSync } from "node:fs";

const [marker, label = "hook"] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  raw += chunk;
});
process.stdin.on("end", () => {
  let tool = "?";
  try {
    tool = String(JSON.parse(raw).tool_name ?? "?");
  } catch {}
  if (marker !== undefined) appendFileSync(marker, `${label}\t${tool}\n`);
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "fixture allow" } }),
  );
});
