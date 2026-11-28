import { Info, Lightbulb, MessageSquareWarning, OctagonAlert, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { remarkAlert } from "remark-github-blockquote-alert";
import type { ExtraProps } from "streamdown";
import { cn } from "@/lib/utils";
import { ALERT_KINDS, type AlertKind } from "./constants";

/*
 * GitHub alerts (`> [!NOTE]` …). remark-github-blockquote-alert turns the blockquote into
 * `<div class="markdown-alert markdown-alert-<kind>">` with a title paragraph holding an inline
 * SVG; this step drops that title (the component draws its own, with a lucide icon) so no SVG
 * has to pass the sanitizer. Streamdown's sanitizer strips the class unless `div` may carry
 * `className` (spike S2), so ALERT_ALLOWED_TAGS allows it, and AlertDiv keeps a class only on a
 * real alert: a raw-HTML `<div class="…">` from agent text never gets app classes.
 */

/** The slice of mdast this step reads. */
interface MdNode {
  type: string;
  children?: MdNode[];
  data?: { hProperties?: { className?: unknown } };
}

const TITLE_CLASS = "markdown-alert-title";
const ALERT_CLASS = "markdown-alert";
const KIND_CLASS_PREFIX = "markdown-alert-";

const isAlert = (node: MdNode): boolean => {
  const className = node.data?.hProperties?.className;
  return Array.isArray(className) && className.includes(ALERT_CLASS);
};

const isTitle = (node: MdNode | undefined): boolean => node?.data?.hProperties?.className === TITLE_CLASS;

const dropTitles = (node: MdNode): void => {
  for (const child of node.children ?? []) {
    if (isAlert(child) && isTitle(child.children?.[0])) child.children = child.children!.slice(1);
    dropTitles(child);
  }
};

// The attacher reads no processor state; called once, its transformer is reused.
const alertTransform = (remarkAlert as unknown as () => (tree: MdNode) => void)();

/** remark: GitHub alerts, without the generated SVG title. */
export const remarkAlerts = () => (tree: MdNode): void => {
  alertTransform(tree);
  dropTitles(tree);
};

/** Streamdown `allowedTags`: let an alert's class through the sanitizer. Module-level: one identity. */
export const ALERT_ALLOWED_TAGS: Record<string, string[]> = { div: ["className", "dir"] };

const ALERT_ICON: Record<AlertKind, LucideIcon> = {
  note: Info,
  tip: Lightbulb,
  important: MessageSquareWarning,
  warning: TriangleAlert,
  caution: OctagonAlert,
};

const ALERT_TITLE: Record<AlertKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const alertKind = (className: string | undefined): AlertKind | null => {
  if (className === undefined) return null;
  const classes = className.split(/\s+/);
  if (!classes.includes(ALERT_CLASS)) return null;
  return ALERT_KINDS.find((kind) => classes.includes(`${KIND_CLASS_PREFIX}${kind}`)) ?? null;
};

/** Streamdown `components.div`: an alert block, or a plain div with no class. */
export function AlertDiv({ className, node: _node, children, ...rest }: ComponentProps<"div"> & ExtraProps) {
  const kind = alertKind(className);
  if (kind === null) return <div {...rest}>{children}</div>;
  const Icon = ALERT_ICON[kind];
  return (
    <div
      {...rest}
      data-testid={`md-alert-${kind}`}
      className={cn(
        "my-4 rounded-md border-l-2 bg-surface px-3 py-2 [&>*:last-child]:mb-0",
        kind === "caution" ? "border-danger" : "border-border",
      )}
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium text-text">
        <Icon aria-hidden className={cn("size-4", kind === "caution" ? "text-danger" : "text-text-muted")} />
        <span>{ALERT_TITLE[kind]}</span>
      </div>
      {children}
    </div>
  );
}
