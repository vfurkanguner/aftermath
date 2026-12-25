import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { WebSource } from "./sources";

const SHOWN = 3;

/** The pages an answer rests on, numbered; past the first three, one line opens the others. */
export function SourceCards({ sources }: { sources: readonly WebSource[] }) {
  const [all, setAll] = useState(false);
  const more = sources.length - SHOWN;
  const listed = all ? sources : sources.slice(0, SHOWN);
  return (
    <div data-testid="turn-sources" className="not-prose flex flex-col gap-3.5">
      <ul aria-label="Sources" className="grid grid-cols-3 gap-3 @max-md/panel:grid-cols-1">
        {listed.map((s, i) => (
          <li key={s.url} className="flex min-w-0">
            <a
              data-testid="turn-source"
              href={s.url}
              target="_blank"
              rel="noreferrer"
              title={s.url}
              className="flex min-w-0 flex-1 flex-col gap-2 rounded-card border border-sidebar-line bg-surface px-3.5 py-3 outline-none hover:border-control-ring focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2 text-ui-sm text-text-muted">
                <span aria-hidden className="flex size-4.5 shrink-0 items-center justify-center rounded-sm bg-s3-fill text-ui-xs leading-none font-semibold text-text uppercase">
                  {s.host.charAt(0)}
                </span>
                <span className="min-w-0 flex-1 truncate">{s.host}</span>
                <span className="shrink-0 tabular-nums">{i + 1}</span>
              </span>
              <span className="line-clamp-2 text-ui-base text-text">{s.title}</span>
            </a>
          </li>
        ))}
      </ul>
      {more <= 0 ? null : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="turn-sources-more"
          aria-expanded={all}
          onClick={() => setAll((a) => !a)}
          className="-ml-1 h-6 self-start px-1 text-text-muted"
        >
          {all ? "Fewer sources" : `${more} more ${more === 1 ? "source" : "sources"}`}
          <Icon name="chevronRight" size="sm" aria-hidden className={all ? "rotate-90" : undefined} />
        </Button>
      )}
    </div>
  );
}
