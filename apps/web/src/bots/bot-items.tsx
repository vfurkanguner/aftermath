import type { BotItem } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useChildThreads } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { ITEM_ICON } from "./bot-words";
import { askBot } from "./bots-store";

const RED: ReadonlySet<BotItem["kind"]> = new Set(["bug", "problem"]);

/** What it found, one row each: what kind it is by its mark, how much it matters at the end. */
export function BotItems({ items }: { readonly items: ReadonlyArray<BotItem> }) {
  return (
    <ul data-testid="bot-items" className="not-prose m-0 flex w-full list-none flex-col divide-y divide-border rounded-card border border-border bg-surface p-0">
      {items.map((x, i) => {
        const red = RED.has(x.kind);
        // "Bug" is the row's own mark: said once.
        const tag = x.kind === "bug" && (x.note === undefined || /^bug$/i.test(x.note)) ? "Bug" : undefined;
        return (
          <li key={i} data-testid="bot-item" data-kind={x.kind} className="flex min-h-13 items-center gap-3.5 px-3.5 py-2">
            <span aria-hidden="true" className={cn("flex size-7.5 shrink-0 items-center justify-center rounded-md", red ? "bg-hue-red-bg text-hue-red" : "bg-s3-fill text-text-muted")}>
              <Icon name={ITEM_ICON[x.kind]} size="sm" weight={red ? "fill" : "regular"} />
            </span>
            <span className={cn("min-w-0 flex-1 truncate text-ui-md", x.kind === "repeat" ? "text-text-muted" : "text-text")} title={x.title}>
              {x.number === undefined ? null : <span className="text-text-muted">{`#${x.number} `}</span>}
              {x.title}
            </span>
            {x.level === undefined ? null : <span className="shrink-0 text-ui-base text-text-muted">{x.level}</span>}
            {tag !== undefined ? (
              <span className="shrink-0 rounded-md bg-hue-red-bg px-2 py-0.5 text-ui-sm font-semibold text-hue-red">{tag}</span>
            ) : x.note === undefined ? null : (
              <span className="shrink-0 text-ui-base text-text-muted">{x.note}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const FIX_MAX = 3;
/** "Fix the bug": a thread of its own for one it showed. Gone once that thread is there. */
export function FixBugs({ botId, threadId, items }: { readonly botId: string; readonly threadId: string; readonly items: ReadonlyArray<BotItem> }) {
  const children = useChildThreads(threadId);
  const [busy, setBusy] = useState<number | null>(null);
  const [opened, setOpened] = useState<ReadonlyMap<number, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const bugs = items.filter((x) => x.kind === "bug" && x.number !== undefined).slice(0, FIX_MAX);
  if (bugs.length === 0) return null;
  const fix = async (number: number): Promise<void> => {
    setBusy(number);
    const r = await askBot((c) => c.StartBotWork({ botId, number }));
    setBusy(null);
    setError(r.ok ? null : r.why);
    if (r.ok) setOpened((was) => new Map(was).set(number, r.value.threadId));
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {bugs.map((x) => {
          const at = opened.get(x.number!) ?? children.find((t) => t.title === x.title)?.id;
          const child = children.find((t) => t.id === at);
          return at !== undefined ? (
            <Button key={x.number} type="button" data-testid="bot-fix-open" variant="chip" size="sm" disabled={child === undefined} onClick={() => child !== undefined && openThread(child.id, child.projectId)}>
              <Icon name="branch" size="sm" aria-hidden="true" />
              {`Open the fix of #${x.number}`}
            </Button>
          ) : (
            <Button key={x.number} type="button" data-testid="bot-fix" variant="primary" size="sm" disabled={busy !== null} onClick={() => void fix(x.number!)}>
              <Icon name="bug" size="sm" aria-hidden="true" />
              {bugs.length === 1 ? "Fix the bug" : `Fix #${x.number}`}
            </Button>
          );
        })}
      </div>
      {error === null ? null : (
        <p role="alert" className="m-0 text-ui-base text-danger-text">
          {error}
        </p>
      )}
    </div>
  );
}
