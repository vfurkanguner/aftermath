import type { DockviewPanelApi } from "dockview-react";
import { XIcon } from "lucide-react";
import { type MouseEvent, type ReactNode, useEffect, useState } from "react";

const MIDDLE_BUTTON = 1;

export interface DockTabProps {
  readonly api: DockviewPanelApi;
  readonly title: string;
  /** Extra `data-*` attributes on the tab root (thread id, kind, terminal id). */
  readonly attrs?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** Drawn before the title: a status dot. */
  readonly leading?: ReactNode;
}

/**
 * The one dock tab shell every panel kind uses: the active flag, the title, a close button, and
 * a middle click that closes. The phase-4 helpers find tabs by `dock-tab` and `dock-tab-close`.
 */
export function DockTab({ api, title, attrs, leading }: DockTabProps) {
  const [active, setActive] = useState(api.isActive);
  useEffect(() => {
    setActive(api.isActive);
    const sub = api.onDidActiveChange((e) => setActive(e.isActive));
    return () => sub.dispose();
  }, [api]);

  const close = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    api.close();
  };

  return (
    <div
      data-testid="dock-tab"
      data-panel-id={api.id}
      {...attrs}
      data-active={active ? "true" : "false"}
      title={title}
      className="group/tab flex h-full max-w-[220px] items-center gap-2 pr-1.5 pl-3 text-[13px]"
      onMouseDown={(e) => {
        // No autoscroll cursor on a middle press.
        if (e.button === MIDDLE_BUTTON) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === MIDDLE_BUTTON) close(e);
      }}
    >
      {leading}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <button
        type="button"
        data-testid="dock-tab-close"
        aria-label="Close tab"
        className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={close}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
