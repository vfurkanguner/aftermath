import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { TextOnlyImage } from "@/media/agent-media";
import { DrawerSection } from "./drawer-section";
import { Icon } from "@/components/ui/icon";

export type DescriptionMode = "preview" | "edit";

export interface DescriptionSectionProps {
  readonly cardId: string;
  readonly description: string;
  readonly mode: DescriptionMode;
  readonly onModeChange: (mode: DescriptionMode) => void;
  readonly onChange: (description: string) => void;
  readonly onBlur: () => void;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly fieldError: string | null;
  /** "Edits will be sent when the card next runs." */
  readonly editedNote: string | null;
  /** Ticket import: a Jira or Linear card's description is untrusted text, shown as text only. */
  readonly plainText?: boolean;
}

/** A description's images render as text, never as an `<img>`: a card never loads a URL it names. */
const DESCRIPTION_COMPONENTS = { img: TextOnlyImage };
/** Rendered text taller than this is clamped behind "Show more". Matches `max-h-60`. */
const CLAMP_PX = 240;
const COPY = {
  empty: "No description.",
  write: "Write one",
  placeholder: "What should the agent do?",
  more: "Show more",
  less: "Show less",
} as const;

/** A ghost toggle (UI v2: the heading's quiet "Edit"); the pressed one reads in the body's colour. */
const SEGMENT =
  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-ui-sm text-text-muted hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none aria-pressed:bg-surface-2 aria-pressed:text-text";

/**
 * The card's description: rendered Markdown by default, the editor one click away (Preview | Edit).
 * Long rendered text is clamped with a fade. The editor stays mounted while previewing (hidden), so
 * its value is always the one being saved.
 */
export function DescriptionSection({
  cardId,
  description,
  mode,
  onModeChange,
  onChange,
  onBlur,
  textareaRef,
  fieldError,
  editedNote,
  plainText = false,
}: DescriptionSectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const renderedRef = useRef<HTMLDivElement>(null);
  const empty = description.trim() === "";
  const previewing = mode === "preview";

  // Whether the rendered text is taller than the clamp: measured after each render and on resize
  // (math and code blocks lay out after their chunks load).
  useLayoutEffect(() => {
    const el = renderedRef.current;
    if (el === null || !previewing) return;
    const measure = () => setOverflows(el.scrollHeight > CLAMP_PX + 1);
    measure();
    const observer = new ResizeObserver(measure);
    for (const child of el.children) observer.observe(child);
    observer.observe(el);
    return () => observer.disconnect();
  }, [previewing, description]);

  const toEdit = () => {
    onModeChange("edit");
    // After the editor is shown.
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  return (
    <DrawerSection
      title="Description"
      action={
        <div role="group" aria-label="Description view" className="inline-flex gap-0.5">
          <button
            type="button"
            data-testid="drawer-description-preview"
            aria-pressed={previewing}
            onClick={() => onModeChange("preview")}
            className={SEGMENT}
          >
            <Icon name="preview" className="size-3" aria-hidden="true" />
            Preview
          </button>
          <button
            type="button"
            data-testid="drawer-description-edit"
            aria-pressed={!previewing}
            onClick={toEdit}
            className={SEGMENT}
          >
            <Icon name="edit" className="size-3" aria-hidden="true" />
            Edit
          </button>
        </div>
      }
    >
      {previewing ? (
        empty ? (
          <div
            data-testid="drawer-description-rendered"
            className="flex items-center gap-1.5 rounded-card border border-dashed border-border px-4 py-3.5 text-ui-base text-text-muted"
          >
            <span>{COPY.empty}</span>
            <button
              type="button"
              onClick={toEdit}
              className="rounded text-text underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              {COPY.write}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-1 rounded-card border border-border bg-surface px-4 py-3.5">
            <div
              ref={renderedRef}
              data-testid="drawer-description-rendered"
              data-clamped={overflows && !expanded ? "true" : "false"}
              className={cn(
                "relative max-w-[72ch] text-ui-base leading-relaxed",
                !expanded && "max-h-60 overflow-hidden",
                overflows &&
                  !expanded &&
                  "[mask-image:linear-gradient(to_bottom,black_calc(100%-48px),transparent)]",
              )}
            >
              {plainText ? (
                <p data-testid="drawer-description-plain" className="m-0 break-words whitespace-pre-wrap text-text">
                  {description}
                </p>
              ) : (
                <RichMarkdown
                  text={description}
                  scopeId={`card-${cardId}`}
                  streaming={false}
                  variant="card"
                  components={DESCRIPTION_COMPONENTS}
                />
              )}
            </div>
            {overflows ? (
              <button
                type="button"
                data-testid="drawer-description-expand"
                aria-expanded={expanded}
                onClick={() => setExpanded((x) => !x)}
                className="inline-flex h-6 w-fit items-center gap-1 rounded px-1 text-ui-sm text-text-muted hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {expanded ? (
                  <Icon name="chevronUp" size="sm" aria-hidden="true" />
                ) : (
                  <Icon name="chevronDown" size="sm" aria-hidden="true" />
                )}
                {expanded ? COPY.less : COPY.more}
              </button>
            ) : null}
          </div>
        )
      ) : null}
      <div hidden={previewing}>
        <Textarea
          ref={textareaRef}
          data-testid="drawer-description"
          aria-label="Description"
          value={description}
          placeholder={COPY.placeholder}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          className="max-h-112 min-h-32 text-ui-base leading-relaxed"
        />
      </div>
      {fieldError !== null ? (
        <p data-testid="drawer-field-error" role="alert" className="text-ui-base text-status-danger">
          {fieldError}
        </p>
      ) : null}
      {editedNote !== null ? (
        <p data-testid="drawer-edited-note" className="text-ui-sm text-text-muted">
          {editedNote}
        </p>
      ) : null}
    </DrawerSection>
  );
}
