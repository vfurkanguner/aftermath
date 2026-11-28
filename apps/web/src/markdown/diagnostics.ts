/*
 * Rich-markdown diagnostics (phase 10), counts only: mermaid renders since start, and those
 * started while their turn was still streaming (must stay 0). Incremented by the lazy mermaid
 * chunk (`mermaid-plugin.ts`); this module stays tiny because the boot bundle imports it.
 */

const counters = { mermaidRenders: 0, mermaidRendersWhileStreaming: 0 };

/** One `mermaid.render` call started; `whileStreaming` when its turn was still open at that moment. */
export const countMermaidRender = (whileStreaming: boolean): void => {
  counters.mermaidRenders += 1;
  if (whileStreaming) counters.mermaidRendersWhileStreaming += 1;
};

/** Diagnostics: mermaid renders since start, and those run while the turn streamed. */
export const markdownDiagnostics = (): {
  mermaidRenders: number;
  mermaidRendersWhileStreaming: number;
} => ({
  mermaidRenders: counters.mermaidRenders,
  mermaidRendersWhileStreaming: counters.mermaidRendersWhileStreaming,
});
