"use client";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { ToolUIPart } from "ai";
import type { ComponentProps, ReactNode } from "react";
import { isValidElement } from "react";
import { Icon } from "@/components/ui/icon";

/*
 * A tool call drawn as a terminal line: one monospace row on the app's
 * darkest surface, a `$` prompt for shell commands, and a status mark at the
 * end of the line instead of a pill. Expanded, it shows the transcript as
 * plain text, the way a terminal would.
 */

const MONO = "font-mono text-[12.5px] leading-5";

export type ToolProps = ComponentProps<typeof Collapsible> & {
  /** A row inside a command group: the group draws the frame and the dividers between rows. */
  grouped?: boolean;
};

export const Tool = ({ className, grouped = false, ...props }: ToolProps) => (
  <Collapsible
    className={cn(
      "not-prose group/tool w-full overflow-hidden bg-bg",
      !grouped && "mb-2 rounded-md border border-border",
      MONO,
      className
    )}
    {...props}
  />
);

type State = ToolUIPart["state"];

const STATUS: Record<State, { label: string; mark: ReactNode }> = {
  "input-streaming": { label: "Pending", mark: <Cursor /> },
  "input-available": { label: "Running", mark: <Cursor /> },
  "approval-requested": {
    label: "Awaiting approval",
    mark: <span className="text-warn">waiting</span>,
  },
  "approval-responded": { label: "Responded", mark: <Cursor /> },
  "output-available": {
    label: "Completed",
    mark: <span className="text-ok">✓</span>,
  },
  "output-error": {
    label: "Error",
    mark: <span className="text-danger">✗ failed</span>,
  },
  "output-denied": {
    label: "Denied",
    mark: <span className="text-danger">✗ denied</span>,
  },
};

function Cursor() {
  return (
    <span
      aria-hidden
      className="inline-block h-[1.05em] w-[0.55em] translate-y-[0.15em] bg-text-muted motion-safe:animate-[tool-cursor-blink_1s_steps(1)_infinite]"
    />
  );
}

/**
 * A summary that ends in a path ("Read /a/long/dir/file.ts") gives way in the middle, not at the
 * end: the directories truncate, the file name stays whole.
 */
function PathTail({ text }: { text: string }) {
  const cut = text.lastIndexOf("/");
  if (cut <= 0 || cut === text.length - 1) {
    return <span className="min-w-0 truncate text-text">{text}</span>;
  }
  return (
    <span className="flex min-w-0 text-text">
      <span className="min-w-0 truncate">{text.slice(0, cut + 1)}</span>
      <span className="max-w-full shrink-0 truncate">{text.slice(cut + 1)}</span>
    </span>
  );
}

export type ToolHeaderProps = {
  title?: string;
  type: ToolUIPart["type"];
  state: State;
  /** Draw the title as a shell command after a `$` prompt. */
  prompt?: boolean;
  /**
   * What the line says instead of the title (a command's own description, "Counted files in
   * each folder"); the title stays the hover text, so the exact command is one hover away.
   */
  label?: string;
  /** The step's mark (UI 15, `StepMark`): what kind of call it is and how it is going. */
  mark?: ReactNode;
  className?: string;
};

export const ToolHeader = ({
  className,
  title,
  type,
  state,
  prompt = false,
  label,
  mark,
  ...props
}: ToolHeaderProps) => {
  const text = title ?? type.split("-").slice(1).join("-");
  const status = STATUS[state];
  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full items-center gap-2 px-3 py-2 text-left outline-none hover:bg-surface focus-visible:bg-surface focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        className
      )}
      title={text}
      {...props}
    >
      <Icon
        name="chevronRight"
        size="sm"
        aria-hidden
        className="shrink-0 text-text-muted transition-transform duration-[var(--motion-fast)] group-data-[state=open]/tool:rotate-90"
      />
      {mark}
      {prompt && label === undefined && (
        <span aria-hidden className="shrink-0 select-none text-text-muted">
          $
        </span>
      )}
      {label !== undefined ? (
        <span className="min-w-0 truncate font-sans text-ui-base text-text">{label}</span>
      ) : prompt ? (
        <span className="min-w-0 truncate text-text">{text}</span>
      ) : (
        <PathTail text={text} />
      )}
      <span className="ml-auto flex shrink-0 items-center pl-2">
        {status.mark}
        <span className="sr-only">{status.label}</span>
      </span>
    </CollapsibleTrigger>
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "border-border border-t text-text outline-none",
      className
    )}
    {...props}
  />
);

const Pre = ({ className, ...props }: ComponentProps<"pre">) => (
  <pre
    className={cn(
      "max-h-80 overflow-auto whitespace-pre-wrap break-words px-3 py-2",
      MONO,
      className
    )}
    {...props}
  />
);

export type ToolInputProps = ComponentProps<"pre"> & {
  input: ToolUIPart["input"];
  /** A shell command: echoed after a `$` prompt instead of as parameters. */
  command?: string;
};

export const ToolInput = ({ className, input, command, ...props }: ToolInputProps) =>
  command === undefined ? (
    <Pre className={cn("text-text-muted", className)} {...props}>
      {JSON.stringify(input, null, 2)}
    </Pre>
  ) : (
    <Pre className={cn("pb-0", className)} {...props}>
      <span aria-hidden className="select-none text-text-muted">$ </span>
      {command}
    </Pre>
  );

export type ToolOutputProps = ComponentProps<"pre"> & {
  output: ToolUIPart["output"];
  errorText: ToolUIPart["errorText"];
};

export const ToolOutput = ({
  className,
  output,
  errorText,
  ...props
}: ToolOutputProps) => {
  if (!(output || errorText)) {
    return null;
  }
  if (errorText) {
    return (
      <Pre className={cn("text-danger", className)} {...props}>
        {errorText}
      </Pre>
    );
  }
  if (isValidElement(output)) {
    return <div className={cn("px-3 py-2", className)}>{output}</div>;
  }
  const text =
    typeof output === "string" ? output : JSON.stringify(output, null, 2);
  return (
    <Pre className={cn("text-text/85", className)} {...props}>
      {text}
    </Pre>
  );
};
