import { memo, type ReactNode, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";

/*
 * Follow-ups G: the Backlog's folded groups (Archived, Follow-ups) share one shell, so a spacing or
 * theme change reaches both: a bordered section, a toggle with an icon, the heading and a chevron,
 * closed by default, and a scrolling list of rows the caller draws. Nothing at all while empty.
 * Test ids: `<testId>`, `<testId>-toggle`, `<testId>-title`.
 */

/** One row's shell: the title opens the card; `children` are the row's own actions. */
export const BacklogGroupRow = memo(function BacklogGroupRow(p: {
  testId: string;
  cardId: string;
  title: string;
  onOpen: () => void;
  children?: ReactNode;
}) {
  return (
    <li data-testid={`${p.testId}-row`} data-card-id={p.cardId} className="flex min-w-0 items-center gap-2 py-0.5 text-ui-sm">
      <button
        type="button"
        data-testid={`${p.testId}-open`}
        onClick={p.onOpen}
        className="h-6 min-w-0 flex-1 truncate text-left text-text-muted hover:text-text hover:underline"
        title={p.title}
      >
        {p.title}
      </button>
      {p.children}
    </li>
  );
});

export const BacklogGroup = memo(function BacklogGroup(p: {
  testId: string;
  ids: readonly string[];
  heading: string;
  icon: IconName;
  row: (id: string) => ReactNode;
  /** Open at first (tests; the board always starts closed). */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(p.defaultOpen ?? false);
  if (p.ids.length === 0) return null;
  return (
    <section
      data-testid={p.testId}
      data-count={p.ids.length}
      data-open={open ? "true" : "false"}
      aria-label={p.heading}
      className="mx-2 mb-2 shrink-0 rounded-md border border-sidebar-line px-2 py-0.5"
    >
      <button
        type="button"
        data-testid={`${p.testId}-toggle`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-7 w-full items-center gap-1.5 text-left text-ui-sm text-text-muted hover:text-text"
      >
        <Icon name={p.icon} size="sm" className="shrink-0" aria-hidden="true" />
        <span data-testid={`${p.testId}-title`}>{p.heading}</span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" className="ml-auto shrink-0" aria-hidden="true" />
      </button>
      {open ? <ul className="max-h-48 overflow-y-auto">{p.ids.map((id) => p.row(id))}</ul> : null}
    </section>
  );
});
