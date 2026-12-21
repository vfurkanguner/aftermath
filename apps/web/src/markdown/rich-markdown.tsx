import { memo } from "react";
import type { Components, StreamdownProps } from "streamdown";
import { lazyComponent } from "@/lib/lazy-component";

type PluggableList = NonNullable<StreamdownProps["remarkPlugins"]>;

export interface RichMarkdownProps {
  text: string;
  /** Unique per rendered message (footnote ids are prefixed with it). */
  scopeId: string;
  /**
   * True while this message itself receives deltas: Streamdown completes partial syntax (math
   * left as source) and disables its copy buttons. False on a finished part of an open turn.
   */
  streaming: boolean;
  /** True while the message's turn is open: no diagram renders until it ends. Defaults to `streaming`. */
  holdDiagrams?: boolean;
  variant: "turn" | "reasoning" | "card";
  components?: Components;
  remarkPlugins?: PluggableList;
  /** Remark plugins appended after Streamdown's defaults (keeps callers free of `streamdown`). */
  extraRemarkPlugins?: PluggableList;
}

export interface StaticMarkdownProbeProps {
  text: string;
  remarkPlugins: PluggableList;
  onParsed: () => void;
}

const LazyRichMarkdownBody = lazyComponent<RichMarkdownProps>(() =>
  import("./rich-markdown-body").then((m) => m.RichMarkdownBody),
);

export const StaticMarkdownProbe = lazyComponent<StaticMarkdownProbeProps>(() =>
  import("./rich-markdown-body").then((m) => m.StaticMarkdownProbeBody),
);

/** Prefetches the Streamdown markdown chunk in idle time after the launch screen clears. */
export const preloadRichMarkdown = (): void => LazyRichMarkdownBody.preload();

/** Agent-authored markdown. Lazy-loaded out of the boot bundle and memoised by props. */
export const RichMarkdown = memo(LazyRichMarkdownBody);
