import { CARD_TITLE_MAX } from "@aftermath/contracts";
import type { ReactNode, RefObject } from "react";
import { Icon } from "@/components/ui/icon";

export interface DrawerHeaderProps {
  readonly title: string;
  readonly titleRef: RefObject<HTMLInputElement | null>;
  readonly onTitleChange: (title: string) => void;
  readonly onTitleBlur: () => void;
  readonly onClose: () => void;
  /** Under the title: the card's properties (`CardMetaBar`). */
  readonly children?: ReactNode;
}

/** The drawer's fixed top: the editable title, the close button, and the card's properties. */
export function DrawerHeader({ title, titleRef, onTitleChange, onTitleBlur, onClose, children }: DrawerHeaderProps) {
  return (
    <header className="flex shrink-0 flex-col gap-3 border-b border-border px-4 pt-3 pb-4">
      <div className="flex items-start gap-2">
        <input
          ref={titleRef}
          data-testid="drawer-title"
          aria-label="Title"
          value={title}
          maxLength={CARD_TITLE_MAX}
          onChange={(e) => onTitleChange(e.target.value)}
          onBlur={onTitleBlur}
          className="-mx-1.5 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-[15px] leading-snug font-medium text-text outline-none hover:border-border focus:border-text-muted"
        />
        <button
          type="button"
          data-testid="drawer-close"
          aria-label="Close card"
          onClick={onClose}
          className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <Icon name="close" aria-hidden="true" />
        </button>
      </div>
      {children}
    </header>
  );
}
