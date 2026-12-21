import { memo, type ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

export const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => (
    <Streamdown
      className={cn(
        "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
      {...props}
    />
  ),
  // Identity checks only: RichMarkdown hands over module-level or memoised objects, so a turn
  // whose own props did not change never re-renders (500-turn threads).
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    prevProps.plugins === nextProps.plugins &&
    prevProps.components === nextProps.components &&
    prevProps.remarkPlugins === nextProps.remarkPlugins &&
    prevProps.remarkRehypeOptions === nextProps.remarkRehypeOptions &&
    prevProps.isAnimating === nextProps.isAnimating &&
    prevProps.animated === nextProps.animated &&
    prevProps.controls === nextProps.controls &&
    prevProps.allowedTags === nextProps.allowedTags &&
    prevProps.remend === nextProps.remend &&
    prevProps.className === nextProps.className,
);

MessageResponse.displayName = "MessageResponse";
