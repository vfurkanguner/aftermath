import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { diffWords, type EditDiff, editDiff } from "./edit-diff";
import { baseName, stepState, stringField, type ToolPart } from "./steps";

/*
 * What a step opens to: the command and what it printed, the lines an edit changed, or what the call
 * was given and gave back. Raw on purpose: the row above it already said it in plain words.
 */

const MONO = "font-mono text-ui-sm leading-5";

function Box({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("max-h-80 overflow-auto rounded-lg bg-s3-fill px-3 py-2.5 whitespace-pre-wrap break-words", MONO, className)}>{children}</div>;
}

const LINE_CLASS: Readonly<Record<string, string>> = { "-": "bg-danger/10", "+": "bg-ok/10", " ": "" };
const SIGN_CLASS: Readonly<Record<string, string>> = { "-": "text-danger", "+": "text-ok", " ": "text-text-muted" };

function DiffCard({ diff }: { diff: EditDiff }) {
  return (
    <div data-testid="tool-diff" className="overflow-hidden rounded-card border border-sidebar-line">
      <div className="flex h-9 items-center gap-3 border-b border-sidebar-line px-3 text-ui-base text-text-muted">
        <span className="min-w-0 flex-1 truncate" title={diff.path}>
          {baseName(diff.path)}
        </span>
        <span className="shrink-0">{diffWords(diff)}</span>
      </div>
      <div className={cn("max-h-80 overflow-auto py-2", MONO)}>
        <div className="w-max min-w-full">
          {diff.lines.map((line, i) => (
            <div key={i} data-sign={line.sign} className={cn("flex min-h-6 items-center gap-3 px-3 whitespace-pre", LINE_CLASS[line.sign])}>
              <span className={cn("w-2 shrink-0 select-none", SIGN_CLASS[line.sign])}>{line.sign}</span>
              <span className="text-text">{line.text}</span>
            </div>
          ))}
          {diff.hidden === 0 ? null : <div className="px-3 pt-1 text-text-muted">{`${diff.hidden} more lines`}</div>}
        </div>
      </div>
    </div>
  );
}

/** What the call was given, when its row's words do not already say all of it. */
const inputText = (part: ToolPart): string | null => {
  if (typeof part.input !== "object" || part.input === null) return part.input === undefined ? null : String(part.input);
  const entries = Object.entries(part.input);
  if (entries.length === 0) return null;
  return entries.length === 1 && typeof entries[0]![1] === "string" ? entries[0]![1] : JSON.stringify(part.input, null, 2);
};

export function ToolDetails({ part }: { part: ToolPart }) {
  const state = stepState(part);
  const output = part.output === null || part.output.trim() === "" ? null : part.output;
  const failed = state === "error";
  const diff = editDiff(part);
  if (diff !== null) {
    return (
      <>
        <DiffCard diff={diff} />
        {failed && output !== null ? <Box className="text-danger">{output}</Box> : null}
      </>
    );
  }
  const command = part.name === "Bash" ? stringField(part, "command") : undefined;
  const given = command ?? inputText(part);
  return (
    <Box>
      {given === null ? null : <div className={command === undefined ? "text-text-muted" : "text-text"}>{given}</div>}
      {output === null ? null : (
        <div data-testid="tool-output" className={failed ? "text-danger" : command === undefined ? "text-text" : "text-text-muted"}>
          {output}
        </div>
      )}
      {given === null && output === null ? <span className="text-text-muted">Nothing to show.</span> : null}
    </Box>
  );
}
